import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { Hono } from "hono";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { hashPassword, verifyPassword } from "../src/auth/password";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { gzipRequest } from "../src/gzip-request";
import * as rateLimit from "../src/rate-limit";
import { _clearWechatTicketsForTests, WECHAT_POLL_MAX_PER_IP, WECHAT_TICKET_MAX_PER_IP } from "../src/routes/auth";
import { publicAssetHeaders } from "../src/routes/studio";
import { resetReleaseCache, sanitizeVersionTag } from "../src/routes/updates";
import * as aiHealth from "../src/services/ai-health";
import { addFollowup, peekFollowups, popFollowups } from "../src/services/ask-followups";
import { Cluster, SharedDict } from "../src/services/cluster";
import { loadDeviceLog, storeDeviceLog } from "../src/services/device-logs";
import { allowRiskyPush, forgetTask, sendBark } from "../src/services/notify";
import { validateHttpUrl } from "../src/services/plugins";
import { checkPublicUrlSync, isLocalOrPrivateHostname, isSameOrigin, verifyPublicUrl } from "../src/services/public-address";
import { onScheduledTaskFinished } from "../src/services/scheduled-tasks";
import { deleteObject, extractConversationMediaKeys, getBytes, uploadBytes } from "../src/services/storage";
import { DeviceConnectionManager, type WsLike } from "../src/services/ws-manager";
import { asObj, matchesEtag, requestOrigin, safeEqual } from "../src/utils/common";

const SECRET = "unit-test-secret-0123456789abcdef";

function makeTestSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "collector-secret-0123456789abcdef",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit:8765",
    MEMENTO_STUDIO_FILMKIT_TOKEN: "srv-filmkit-token",
    ...overrides,
  });
}

function makeFakeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alice@example.com",
    name: "Alice",
    role: "viewer",
    status: "active",
    collectorToken: "tok-alice",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** Chainable mock Drizzle DB returning queued result sets per select/insert/update call. */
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
            returning: () => p,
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

describe("P0: SSRF protection (public-address, plugins, studio, llm, notify)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checkPublicUrlSync & verifyPublicUrl reject private/loopback/metadata/single-label targets and accept public ones", async () => {
    for (const bad of [
      "http://127.0.0.1:8080",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5:8000",
      "http://172.16.0.1:6379",
      "http://192.168.1.10/admin",
      "http://[::1]:8000",
      "http://[::ffff:127.0.0.1]:8000",
      "http://localhost:11434/v1",
      "http://foo.local/api",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://redis:6379",
      "http://filmkit:8765",
      "file:///etc/passwd",
      "ftp://example.com/a",
    ]) {
      expect(checkPublicUrlSync(bad).ok, bad).toBe(false);
    }

    expect(isLocalOrPrivateHostname("localhost")).toBe(true);
    expect(isLocalOrPrivateHostname("api.example.com")).toBe(false);

    const dnsPrivate = await verifyPublicUrl("https://evil-rebind.example.com", {
      resolveDns: async () => ["127.0.0.1"],
    });
    expect(dnsPrivate.ok).toBe(false);

    const dnsPublic = await verifyPublicUrl("https://api.example.com/v1", {
      resolveDns: async () => ["93.184.216.34"],
    });
    expect(dnsPublic.ok).toBe(true);

    expect(isSameOrigin("http://filmkit:8765/api", "http://filmkit:8765")).toBe(true);
    expect(isSameOrigin("https://evil.example.com", "http://filmkit:8765")).toBe(false);
  });

  it("plugins validateHttpUrl blocks private/loopback/metadata URLs", () => {
    expect(() => validateHttpUrl("http://127.0.0.1:8765", "演播台地址")).toThrow();
    expect(() => validateHttpUrl("http://169.254.169.254", "推送地址")).toThrow();
    expect(() => validateHttpUrl("http://redis:6379", "推送地址")).toThrow();
    expect(validateHttpUrl("https://studio.example.com/", "演播台地址")).toBe("https://studio.example.com");
  });

  it("POST /api/plugins/:id/test uses redirect: manual and rejects redirects without leaking bodies", async () => {
    const user = makeFakeUser({
      pluginSettings: {
        wechat_publish: {
          installed: true,
          enabled: true,
          config: { api_base_url: "https://93.184.216.34" },
        },
      },
    });
    const settings = makeTestSettings();
    const db = makeQueueDb([[user]]);
    const app = createApp({ settings, db, redis: () => null });
    const token = await createAccessToken(user.id, user.role, SECRET, 60);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("SUPER_SECRET_INTERNAL_BODY", { status: 302, headers: { location: "http://169.254.169.254/" } }),
    );
    const res = await app.request("/api/plugins/wechat_publish/test", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; message: string };
    expect(data.ok).toBe(false);
    expect(data.message).toContain("重定向");
    expect(data.message).not.toContain("SUPER_SECRET_INTERNAL_BODY");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://93.184.216.34/health",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("studio routes allow server default filmkit, block custom private filmkit_url, and gate X-Public-Asset-Auth by same-origin", async () => {
    const settings = makeTestSettings();
    const evilUser = makeFakeUser({
      pluginSettings: {
        studio: {
          installed: true,
          enabled: true,
          config: { use_server_default: false, filmkit_url: "http://169.254.169.254" },
        },
      },
    });
    const app = createApp({ settings, db: makeQueueDb([[evilUser]]), redis: () => null });
    const token = await createAccessToken(evilUser.id, evilUser.role, SECRET, 60);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const blocked = await app.request("/api/studio/presets", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(blocked.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Verify publicAssetHeaders only forwards Authorization when targeting settings.studioFilmkitUrl origin
    const probeApp = new Hono<{ Variables: { deps: { settings: typeof settings } } }>();
    probeApp.use("*", async (c, next) => {
      c.set("deps", { settings });
      await next();
    });
    probeApp.get("/probe", (c) => {
      const target = c.req.query("target") || "";
      return c.json(publicAssetHeaders(c as unknown as Parameters<typeof publicAssetHeaders>[0], target));
    });

    const trustedRes = await probeApp.request("/probe?target=http://filmkit:8765", {
      headers: { authorization: "Bearer user-jwt-secret", host: "mem.ihasy.com" },
    });
    const trustedHdrs = (await trustedRes.json()) as Record<string, string>;
    expect(trustedHdrs["X-Public-Asset-Auth"]).toBe("Bearer user-jwt-secret");

    const thirdPartyRes = await probeApp.request("/probe?target=https://thirdparty.example.com", {
      headers: { authorization: "Bearer user-jwt-secret", host: "mem.ihasy.com" },
    });
    const thirdPartyHdrs = (await thirdPartyRes.json()) as Record<string, string>;
    expect(thirdPartyHdrs["X-Public-Asset-Auth"]).toBeUndefined();
  });

  it("POST /api/profile/llm/test blocks private URLs without allowlist, allows allowlisted hosts, and hides upstream response bodies", async () => {
    const user = makeFakeUser();
    const token = await createAccessToken(user.id, user.role, SECRET, 60);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("SENSITIVE_AWS_CREDENTIAL_SECRET_BODY", { status: 500 }),
    );

    // Without MEMENTO_ALLOWED_MODEL_HOSTS: loopback is rejected before fetch
    const appNoAllow = createApp({ settings: makeTestSettings(), db: makeQueueDb([[user]]), redis: () => null });
    const rBlocked = await appNoAllow.request("/api/profile/llm/test", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ base_url: "http://127.0.0.1:11434/v1", model: "qwen" }),
    });
    const bodyBlocked = (await rBlocked.json()) as { ok: boolean; error: string };
    expect(bodyBlocked.ok).toBe(false);
    expect(bodyBlocked.error).toContain("安全策略拦截");
    expect(fetchSpy).not.toHaveBeenCalled();

    // With explicit allowlist: host is allowed, redirect is manual, and raw 500 body is NOT echoed
    const appAllow = createApp({
      settings: makeTestSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "127.0.0.1" }),
      db: makeQueueDb([[user]]),
      redis: () => null,
    });
    const rAllowed = await appAllow.request("/api/profile/llm/test", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ base_url: "http://127.0.0.1:11434/v1", model: "qwen" }),
    });
    const bodyAllowed = (await rAllowed.json()) as { ok: boolean; status_code: number; error: string };
    expect(bodyAllowed.ok).toBe(false);
    expect(bodyAllowed.status_code).toBe(500);
    expect(bodyAllowed.error).toContain("HTTP 500");
    expect(bodyAllowed.error).not.toContain("SENSITIVE_AWS_CREDENTIAL_SECRET_BODY");
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/v1/chat/completions",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("notify sendBark ntfy branch sends redirect: manual", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
    const ok = await sendBark("https://93.184.216.34/my-topic", "Title", "Body");
    expect(ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://93.184.216.34/my-topic",
      expect.objectContaining({ redirect: "manual", method: "POST" }),
    );
  });
});

describe("P0: Share IDOR protection, ws-manager unhandledRejection fix, async bcrypt & WeChat rate limits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rateLimit.resetLocalForTests();
    _clearWechatTicketsForTests();
  });

  it("POST /api/share rejects unauthorized foreign conversation document UUIDs (IDOR)", async () => {
    const viewer = makeFakeUser({ role: "viewer" });
    const foreignDocId = "22222222-2222-4222-8222-222222222222";
    // Queries: 1) currentUser -> [viewer], 2) userMachineIds -> [], 3) askConversations -> [], 4) documents (filtered by user machines) -> []
    const db = makeQueueDb([[viewer], [], [], []]);
    const app = createApp({ settings: makeTestSettings(), db, redis: () => null });
    const token = await createAccessToken(viewer.id, viewer.role, SECRET, 60);

    const res = await app.request("/api/share", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "conversation", target_id: foreignDocId }),
    });
    expect(res.status).toBe(403);
  });

  it("GET /api/share/public/:token/data refuses to leak another user's document UUID", async () => {
    const owner = makeFakeUser({ id: "11111111-1111-4111-8111-111111111111", role: "viewer" });
    const foreignDocId = "22222222-2222-4222-8222-222222222222";
    const shareRow = {
      id: "33333333-3333-4333-8333-333333333333",
      token: "publictok123",
      kind: "conversation",
      targetId: foreignDocId,
      ownerUserId: owner.id,
      targetUserId: null,
      title: "Leaked?",
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    // Queries: 1) loadActiveShare -> [shareRow], 2) load owner -> [owner], 3) askConversations -> [],
    // 4) userMachineIds(owner) -> [{id: 'own-machine'}], 5) documents with machineFilter -> [] (foreign doc excluded!)
    const db = makeQueueDb([[shareRow], [owner], [], [{ id: "44444444-4444-4444-8444-444444444444" }], []]);
    const app = createApp({ settings: makeTestSettings(), db, redis: () => null });

    const res = await app.request("/api/share/public/publictok123/data");
    expect(res.status).toBe(404);
  });

  it("ws-manager cancels pending timers cleanly when send fails (zero unhandledRejection)", async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const cl = new Cluster("test-pod-ws");
      const mgr = new DeviceConnectionManager(cl);
      const failingWs: WsLike = {
        readyState: WebSocket.OPEN,
        send(_data, cb) {
          cb?.(new Error("socket broken"));
        },
      };

      await mgr.register("dev-1", failingWs);
      const rStat = await mgr.requestFileStat("dev-1", "/tmp/a", 0.1);
      expect(rStat.exists).toBe(false);

      await mgr.register("dev-2", failingWs);
      const rChunk = await mgr.requestFileChunk("dev-2", "/tmp/a", 0, 10, 0.1);
      expect(rChunk).toBeNull();

      await mgr.register("dev-3", failingWs);
      const rP2p = await mgr.requestP2pAnswer("dev-3", "v=0", [], 0.1);
      expect(rP2p.error).toBeTruthy();

      await mgr.register("dev-4", failingWs);
      const rReq = await mgr.requestDevice("dev-4", { type: "ping" }, 0.1);
      expect(rReq.code).toBe("offline");

      // Wait longer than the 0.1s timeouts to prove every timer was cleared
      await new Promise((r) => setTimeout(r, 220));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("async hashPassword and verifyPassword return promises and verify correctly", async () => {
    const p = hashPassword("async-pass-123");
    expect(p).toBeInstanceOf(Promise);
    const hash = await p;
    expect(await verifyPassword("async-pass-123", hash)).toBe(true);
    expect(await verifyPassword("wrong", hash)).toBe(false);
  });

  it("WeChat /wechat/ticket and /wechat/poll enforce per-IP rate limits", async () => {
    const app = createApp({ settings: makeTestSettings(), db: makeQueueDb([]), redis: () => null });
    const ipHeader = { "x-real-ip": "203.0.113.9" };

    for (let i = 0; i < WECHAT_TICKET_MAX_PER_IP; i++) {
      const r = await app.request("/api/auth/wechat/ticket", { headers: ipHeader });
      expect(r.status).toBe(200);
    }
    const blockedTicket = await app.request("/api/auth/wechat/ticket", { headers: ipHeader });
    expect(blockedTicket.status).toBe(429);

    const pollIp = { "x-real-ip": "203.0.113.10" };
    for (let i = 0; i < WECHAT_POLL_MAX_PER_IP; i++) {
      const r = await app.request("/api/auth/wechat/poll?ticket=999999", { headers: pollIp });
      expect(r.status).toBe(200);
    }
    const blockedPoll = await app.request("/api/auth/wechat/poll?ticket=999999", { headers: pollIp });
    expect(blockedPoll.status).toBe(429);
  });
});

describe("P1 & P2: gzip bounds, updates streaming/cache, storage deleteObject, standalone ai-health, atomic cluster Lua & common utils", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    aiHealth.resetLocalHealthForTests();
    resetReleaseCache();
  });

  it("gzipRequest rejects oversized Content-Length and oversized chunked streams with 413", async () => {
    const app = new Hono();
    app.use("*", gzipRequest(64));
    app.post("/echo", async (c) => c.text(await c.req.text()));

    const rHeader = await app.request("/echo", {
      method: "POST",
      headers: { "content-encoding": "gzip", "content-length": "999999" },
      body: gzipSync(Buffer.from("hi")),
    });
    expect(rHeader.status).toBe(413);

    const bigCompressed = Buffer.alloc(2048, 0x41);
    const rStream = await app.request("/echo", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: bigCompressed,
    });
    expect(rStream.status).toBe(413);

    const okRes = await app.request("/echo", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: gzipSync(Buffer.from("hello-gzip")),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe("hello-gzip");
  });

  it("updates sanitizeVersionTag strips invalid/oversized tags and streams local installers", async () => {
    expect(sanitizeVersionTag("1.0.191")).toBe("1.0.191");
    expect(sanitizeVersionTag("v1.2.3-beta.1")).toBe("v1.2.3-beta.1");
    expect(sanitizeVersionTag("../../etc/passwd")).toBe("");
    expect(sanitizeVersionTag("1.0.0\r\nX-Injected: 1")).toBe("");
    expect(sanitizeVersionTag("1.".repeat(50))).toBe("");

    const dir = await mkdtemp(join(tmpdir(), "memento-upd-stream-"));
    try {
      const payload = Buffer.from("ZIP_STREAM_PAYLOAD_1234567890");
      await writeFile(join(dir, "Memento-1.0.191-arm64-mac.zip"), payload);
      const app = createApp({
        settings: makeTestSettings({ MEMENTO_UPDATES_DIR: dir }),
        db: makeQueueDb([]),
        redis: () => null,
      });
      const res = await app.request("/api/system/update/Memento-1.0.191-arm64-mac.zip");
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(payload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("storage deleteObject removes local file + .ctype and extractConversationMediaKeys scopes to owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-store-del-"));
    try {
      const settings = makeTestSettings({ MEMENTO_STORAGE_DIR: dir });
      const key = "videos/u/userA/clip123.mp4";
      expect(await uploadBytes(settings, key, Buffer.from("mp4bytes"), "video/mp4")).toBe(key);
      expect((await getBytes(settings, key))[0]).toEqual(Buffer.from("mp4bytes"));

      expect(await deleteObject(settings, key)).toBe(true);
      expect((await getBytes(settings, key))[0]).toBeNull();
      await expect(stat(join(dir, `${key}.ctype`))).rejects.toThrow();
      expect(await deleteObject(settings, key)).toBe(false);

      const keys = extractConversationMediaKeys(
        [
          {
            role: "assistant",
            content:
              "![v](/api/media/video/u/userA/clip123.mp4?exp=1&sig=x) ![other](/api/media/video/u/userB/other.mp4)",
          },
          {
            role: "user",
            content: "check /tmp/memento_images/conv1/image_1.png",
            images: ["/api/media/image/u/userA/pic.png?exp=1&sig=y"],
          },
        ],
        "userA",
      );
      expect(keys).toContain("videos/u/userA/clip123.mp4");
      expect(keys).toContain("images/u/userA/pic.png");
      expect(keys).toContain("chat-images/userA/conv1/image_1.png");
      expect(keys).not.toContain("videos/u/userB/other.mp4");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("standalone ai-health records in-process metrics and returns available: true without Redis", async () => {
    await aiHealth.recordCall(null, "ask", "ok", { provider: "deepseek", model: "deepseek-chat", latencyMs: 420 });
    await aiHealth.recordCall(null, "ask", "failed", {
      failures: [{ provider: "deepseek", model: "deepseek-chat", reason: "timeout", detail: "timed out after 15s" }],
    });
    const sum = await aiHealth.summary(null, 24);
    expect(sum.available).toBe(true);
    expect(sum.calls).toEqual({ total: 2, ok: 1, fallback: 0, failed: 1 });
    expect(sum.models[0]).toMatchObject({ provider: "deepseek", model: "deepseek-chat", ok: 1, failed: 1, avg_latency_ms: 420 });
    expect(sum.recent_errors?.[0]).toMatchObject({ reason: "timeout", label: "超时", fatal: true });
  });

  it("cluster uses atomic Redis Lua eval for lock/lease operations and bounds SharedDict", async () => {
    const evalCalls: { script: string; args: unknown[] }[] = [];
    const fakeRedis = {
      eval: vi.fn(async (script: string, _n: number, ...args: unknown[]) => {
        evalCalls.push({ script, args });
        return 1;
      }),
      set: vi.fn(async () => "OK"),
      publish: vi.fn(async () => 1),
      pipeline: () => ({ hset: () => {}, expire: () => {}, exec: async () => [] }),
    } as unknown as Redis;

    const cl = new Cluster("pod-lua-1");
    (cl as unknown as { cmd: Redis; available: boolean }).cmd = fakeRedis;
    (cl as unknown as { cmd: Redis; available: boolean }).available = true;

    expect(await cl.holdLease("sched:demo", 60)).toBe(true);
    await cl.renewLock("job1", "tok-1", 30);
    await cl.releaseLease("sched:demo", 5);
    await cl.unlock("job1", "tok-1");

    expect(evalCalls).toHaveLength(4);
    expect(evalCalls[0]!.script).toContain('redis.call("set"');
    expect(evalCalls[1]!.script).toContain('redis.call("pexpire"');
    expect(evalCalls[2]!.script).toContain('redis.call("pttl"');
    expect(evalCalls[3]!.script).toContain('redis.call("del"');

    const dict = new SharedDict<number>(new Cluster("pod-dict"), "test", 60, 3);
    dict.set(["a"], 1);
    dict.set(["b"], 2);
    dict.set(["c"], 3);
    dict.set(["d"], 4);
    expect(dict.data.size).toBe(3);
    expect(dict.data.has("a")).toBe(false);
    expect(dict.data.get("d")).toBe(4);
  });

  it("standalone memory stores (followups, device-logs, notify risky push) work cleanly without Redis", async () => {
    expect(await addFollowup("u1", "c1", "first")).toBe(true);
    expect(await addFollowup("u1", "c1", "first")).toBe(false); // dedup
    expect((await peekFollowups("u1", "c1")).map((i) => i.text)).toEqual(["first"]);
    expect((await popFollowups("u1", "c1")).map((i) => i.text)).toEqual(["first"]);
    expect(await peekFollowups("u1", "c1")).toEqual([]);

    const deps = { settings: makeTestSettings(), db: makeQueueDb([]), redis: () => null };
    await storeDeviceLog(deps, "m1", ["line-1", "line-2"]);
    expect((await loadDeviceLog(deps, "m1"))?.lines).toEqual(["line-1", "line-2"]);

    for (let i = 0; i < 5; i++) expect(await allowRiskyPush(null, "t-risk")).toBe(true);
    expect(await allowRiskyPush(null, "t-risk")).toBe(false);
    await forgetTask(null, "t-risk");
    expect(await allowRiskyPush(null, "t-risk")).toBe(true);
  });

  it("onScheduledTaskFinished upserts user_memories via onConflictDoUpdate so repeated runs succeed", async () => {
    const conflictSpy = vi.fn(async () => []);
    const stRow = {
      id: "55555555-5555-4555-8555-555555555555",
      userId: "11111111-1111-4111-8111-111111111111",
      title: "晨检",
      device: "mac-1",
      agent: "shell",
      prompt: "echo ok",
      cwd: "/tmp",
      permissionMode: "full",
      schedule: "daily:09:00",
      tzOffsetMin: 480,
      enabled: true,
      lastRunAt: null,
      nextRunAt: null,
      lastTaskId: null,
      lastStatus: null,
      createdAt: new Date().toISOString(),
    };
    const db = makeQueueDb([[stRow], [makeFakeUser()]], {
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: conflictSpy,
        }),
      }),
    });
    const ok = await onScheduledTaskFinished(
      { db, settings: makeTestSettings(), redis: () => null },
      {
        id: "66666666-6666-4666-8666-666666666666",
        deviceId: "mac-1",
        machineId: null,
        userId: stRow.userId,
        action: "shell",
        payload: { scheduled_task_id: stRow.id },
        status: "succeeded",
        stdout: "all green",
        stderr: "",
        error: null,
        exitCode: 0,
        timeoutSeconds: 600,
        alerts: [],
        events: [],
        sessionId: null,
        createdAt: new Date().toISOString(),
        dispatchedAt: null,
        finishedAt: new Date().toISOString(),
      },
    );
    expect(ok).toBe(true);
    expect(conflictSpy).toHaveBeenCalledTimes(1);
  });

  it("data-io logs structured JSON error on unexpected export failure before returning 500", async () => {
    const user = makeFakeUser();
    const token = await createAccessToken(user.id, user.role, SECRET, 60);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // First select is currentUser -> [user]; next select (inside buildExport) throws an unexpected DB error
    let call = 0;
    const failingDb = {
      select: () => {
        call++;
        if (call === 1) {
          const p = Promise.resolve([user]);
          const chain: Record<string, unknown> = { from: () => chain, where: () => chain, limit: () => p };
          return chain;
        }
        throw new Error("simulated-db-disk-full");
      },
    } as unknown as Db;
    const app = createApp({ settings: makeTestSettings(), db: failingDb, redis: () => null });
    const res = await app.request("/api/data/export", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(500);
    expect(errSpy).toHaveBeenCalled();
    const logged = String(errSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain("data_export_failed");
    expect(logged).toContain("simulated-db-disk-full");
  });

  it("media /api/media/video streams lazily with pull backpressure and honors cancel()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-video-pull-"));
    try {
      const settings = makeTestSettings({ MEMENTO_STORAGE_DIR: dir });
      const user = makeFakeUser();
      const key = `videos/u/${user.id}/demo.mp4`;
      // 2.5 MiB payload (> 2 chunks of 1 MiB)
      const data = Buffer.alloc(2_600_000, 0x56);
      await uploadBytes(settings, key, data, "video/mp4");
      const token = await createAccessToken(user.id, user.role, SECRET, 60);
      const app = createApp({ settings, db: makeQueueDb([[user]]), redis: () => null });

      const res = await app.request(`/api/media/video/u/${user.id}/demo.mp4`, {
        headers: { authorization: `Bearer ${token}`, range: "bytes=0-2599999" },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 0-2599999/2600000");
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(1024 * 1024);
      // Cancel midway cleanly without throwing
      await reader.cancel();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("utils/common helpers (safeEqual, asObj, matchesEtag, requestOrigin) handle edge cases", async () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("abc", "abd")).toBe(false);

    expect(asObj({ a: 1 })).toEqual({ a: 1 });
    expect(asObj([1, 2])).toEqual({});
    expect(asObj('{"k":"v"}', { parseJsonString: true })).toEqual({ k: "v" });
    expect(asObj("not-json", { parseJsonString: true })).toEqual({});

    expect(matchesEtag('W/"abc"', '"abc"')).toBe(true);
    expect(matchesEtag('"x", W/"abc"', '"abc"')).toBe(true);
    expect(matchesEtag("*", '"abc"')).toBe(true);
    expect(matchesEtag('"other"', '"abc"')).toBe(false);

    const app = new Hono();
    app.get("/o", (c) => c.text(requestOrigin(c as unknown as Parameters<typeof requestOrigin>[0], c.req.query("pub"))));
    const r1 = await app.request("/o?pub=https://mem.ihasy.com/");
    expect(await r1.text()).toBe("https://mem.ihasy.com");
    const r2 = await app.request("/o", { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "proxy.example.com" } });
    expect(await r2.text()).toBe("https://proxy.example.com");
  });
});
