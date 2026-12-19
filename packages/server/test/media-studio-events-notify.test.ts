import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { AppEnv, Deps } from "../src/context";
import { machines } from "../src/db/pulled/schema";
import { errorResponse } from "../src/http";
import { mediaRoutes } from "../src/routes/media";
import * as aiHealth from "../src/services/ai-health";
import { isDuplicatePush, notifyUser } from "../src/services/notify";
import { runHealthCheck } from "../src/services/scheduler";
import { publishEvent, publishEventThrottled, subscribeStream } from "../src/services/sse";
import { signVideoLinksInText, signVideoUrl, storeVideoBytes } from "../src/services/storage";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_artifact_media_stream.py, test_studio_media.py,
// test_live_events.py, test_notify_service.py, and test_health_check.py.

const TEST_REDIS = process.env.MEMENTO_TEST_REDIS_URL || "";

async function readChunks(stream: ReadableStream<Uint8Array>, count: number, timeoutMs = 1500): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    for (let i = 0; i < count && Date.now() < deadline; i++) {
      const rem = Math.max(20, deadline - Date.now());
      const res = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), rem)),
      ]);
      if (res.done || !res.value) break;
      buf += dec.decode(res.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return buf;
}

describe("video link signing, SSE throttle & replay (pure)", () => {
  it("signVideoUrl & signVideoLinksInText sign /api/media/video/... links cleanly", () => {
    const raw = "/api/media/video/videos/u/u1/abc123.mp4";
    const signed = signVideoUrl(raw, "sec-video", 1_800_000_000);
    expect(signed).toMatch(/^\/api\/media\/video\/videos\/u\/u1\/abc123\.mp4\?exp=\d+&sig=[0-9a-f]+$/);
    const md = `成片已发布：[点击观看](${raw})`;
    const resigned = signVideoLinksInText(md, "sec-video", 1_800_000_000);
    expect(resigned).toContain(signed);
  });

  it("subscribeStream replays events after Last-Event-ID and isolates per user", async () => {
    const u1 = crypto.randomUUID();
    const u2 = crypto.randomUUID();
    publishEvent("ask_run", { conv: "c1" }, u1);
    publishEvent("ask_run", { conv: "c2" }, u2);

    const ac = new AbortController();
    const out1 = await readChunks(subscribeStream(u1, 0, ac.signal), 3, 250);
    ac.abort();
    expect(out1).toContain('"conv":"c1"');
    expect(out1).not.toContain('"conv":"c2"');
  });

  it("publishEventThrottled sends first and trailing update in a burst", async () => {
    const uid = crypto.randomUUID();
    const ac = new AbortController();
    const stream = subscribeStream(uid, null, ac.signal);
    const readerPromise = readChunks(stream, 4, 350);

    publishEventThrottled("ask_run_step", { step: "first" }, uid, 0.08);
    publishEventThrottled("ask_run_step", { step: "mid" }, uid, 0.08);
    publishEventThrottled("ask_run_step", { step: "last" }, uid, 0.08);

    const out = await readerPromise;
    ac.abort();
    expect(out).toContain('"step":"first"');
    expect(out).toContain('"step":"last"');
    expect(out).not.toContain('"step":"mid"');
  });

  it("GET/HEAD /api/media/public/:name serves allowlisted promo video with HTTP 206 Range and blocks unknown keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-public-media-"));
    try {
      await mkdir(join(dir, "videos", "public"), { recursive: true });
      await writeFile(join(dir, "videos", "public", "memento-promo-1080p.mp4"), Buffer.from("0123456789abcdefghij"));

      const settings = { ...loadSettings({}), storageDir: dir };
      const mini = new Hono<AppEnv>();
      mini.use("*", async (c, next) => {
        c.set("deps", { settings } as unknown as Deps);
        await next();
      });
      mini.route("/api/media", mediaRoutes);
      mini.onError((err, c) => errorResponse(c, err));

      // Unknown / traversal name rejected with 404
      expect((await mini.request("/api/media/public/other.mp4")).status).toBe(404);
      expect((await mini.request("/api/media/public/..%2Fsecret.mp4")).status).toBe(404);

      // HEAD full
      const headFull = await mini.request("/api/media/public/memento-promo-1080p.mp4", { method: "HEAD" });
      expect(headFull.status).toBe(200);
      expect(headFull.headers.get("content-length")).toBe("20");
      expect(headFull.headers.get("accept-ranges")).toBe("bytes");
      expect(headFull.headers.get("cache-control")).toContain("public");
      expect(headFull.headers.get("access-control-allow-origin")).toBe("*");

      // GET full 200
      const getFull = await mini.request("/api/media/public/memento-promo-1080p.mp4");
      expect(getFull.status).toBe(200);
      expect(Buffer.from(await getFull.arrayBuffer()).toString()).toBe("0123456789abcdefghij");

      // GET partial 206
      const partial = await mini.request("/api/media/public/memento-promo-1080p.mp4", {
        headers: { range: "bytes=4-9" },
      });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe("bytes 4-9/20");
      expect(partial.headers.get("content-length")).toBe("6");
      expect(Buffer.from(await partial.arrayBuffer()).toString()).toBe("456789");

      // HEAD partial 206
      const headPartial = await mini.request("/api/media/public/memento-promo-1080p.mp4", {
        method: "HEAD",
        headers: { range: "bytes=0-3" },
      });
      expect(headPartial.status).toBe(206);
      expect(headPartial.headers.get("content-range")).toBe("bytes 0-3/20");

      // Bad range 416
      const badRange = await mini.request("/api/media/public/memento-promo-1080p.mp4", {
        headers: { range: "bytes=100-200" },
      });
      expect(badRange.status).toBe(416);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!TEST_DB)("media 206 Range, device file stream, live events, notify, and balance alerts (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let viewer: Awaited<ReturnType<typeof addUser>>;
  let ownerAuth: Record<string, string>;
  let viewerToken: string;
  let storageDir: string;

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), "memento-media-test-"));
    ctx = await setupApp();
    ctx.settings.storageDir = storageDir;
    owner = await addUser(ctx.db, { role: "owner" });
    viewer = await addUser(ctx.db, { role: "viewer" });
    ownerAuth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
    viewerToken = await createAccessToken(viewer.id, viewer.role, ctx.settings.secretKey, 60);
    await ctx.db.insert(machines).values({
      id: crypto.randomUUID(),
      name: "mac-stream (Darwin)",
      collectorTokenHash: "tok-stream-mac",
      userId: owner.id,
      lastHeartbeat: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    await ctx?.sql.end();
    await rm(storageDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GET /api/media/video/* serves 200, HTTP 206 byte ranges, 416 bad range, and enforces signature/auth", async () => {
    const payload = Buffer.from("0123456789abcdefghij");
    const urlPath = await storeVideoBytes(ctx.settings, owner.id, "clip.mp4", payload, "video/mp4");
    const signed = signVideoUrl(urlPath, ctx.settings.secretKey);

    // Unsigned without auth -> 403
    expect((await ctx.app.request(urlPath)).status).toBe(403);
    // Other user's auth -> 403
    expect((await ctx.app.request(urlPath, { headers: { authorization: `Bearer ${viewerToken}` } })).status).toBe(403);

    // Signed full 200
    const full = await ctx.app.request(signed);
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).toString()).toBe("0123456789abcdefghij");
    expect(full.headers.get("accept-ranges")).toBe("bytes");

    // HTTP 206 partial range
    const partial = await ctx.app.request(signed, { headers: { range: "bytes=5-9" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 5-9/20");
    expect(Buffer.from(await partial.arrayBuffer()).toString()).toBe("56789");

    // Out-of-bounds range -> 416
    const badRange = await ctx.app.request(signed, { headers: { range: "bytes=99-120" } });
    expect(badRange.status).toBe(416);
  });

  it("GET /api/devices/:id/files/locate never leaks arbitrary server files and asks devices instead", async () => {
    const req = vi.spyOn(wsManager, "requestFileStat").mockResolvedValue({ exists: false, error: "not found" });
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    const res = await ctx.app.request(`/api/devices/tok-stream-mac/files/locate?path=${encodeURIComponent("/etc/hosts")}`, {
      headers: ownerAuth,
    });
    expect(res.status).toBe(404);
    expect(req).toHaveBeenCalled();
  });

  it("GET /api/devices/:id/files/stream handles double-encoded Chinese paths and HEAD requests", async () => {
    const bodyBytes = Buffer.from("中文内容测试");
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestFileStat").mockResolvedValue({ exists: true, size: bodyBytes.length, mtime: 1700000000 });
    vi.spyOn(wsManager, "requestFileChunk").mockResolvedValue(bodyBytes);

    const doubleEncoded = encodeURIComponent(encodeURIComponent("/Users/x/报告.txt"));
    const headRes = await ctx.app.request(`/api/devices/tok-stream-mac/files/stream?path=${doubleEncoded}`, {
      method: "HEAD",
      headers: ownerAuth,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(bodyBytes.length));

    const getRes = await ctx.app.request(`/api/devices/tok-stream-mac/files/stream?path=${doubleEncoded}`, {
      headers: ownerAuth,
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("中文内容测试");
  });

  it("GET /api/events/stream rejects missing token & main query JWT (401) and accepts header or short-lived ticket", async () => {
    expect((await ctx.app.request("/api/events/stream")).status).toBe(401);
    expect((await ctx.app.request(`/api/events/stream?token=${encodeURIComponent(viewerToken)}`)).status).toBe(401);

    const ac1 = new AbortController();
    const resHeader = await ctx.app.request("/api/events/stream", { headers: ownerAuth, signal: ac1.signal });
    expect(resHeader.status).toBe(200);
    expect(resHeader.headers.get("content-type")).toContain("text/event-stream");
    ac1.abort();

    const ticketRes = await ctx.app.request("/api/auth/media-ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "stream_ticket" }),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket: streamTicket } = (await ticketRes.json()) as { ticket: string };

    const ac2 = new AbortController();
    const resQuery = await ctx.app.request(`/api/events/stream?ticket=${encodeURIComponent(streamTicket)}`, { signal: ac2.signal });
    expect(resQuery.status).toBe(200);
    ac2.abort();
  });

  it("notifyUser pushes live notification event to user's SSE stream and deduplicates bursts", async () => {
    const uid = crypto.randomUUID();
    // Sliding window dedup (exact + normalized device prefix / alert suffix)
    expect(await isDuplicatePush(null, uid, "测试标题", "测试内容")).toBe(false);
    expect(await isDuplicatePush(null, uid, "测试标题", "测试内容")).toBe(true);
    expect(await isDuplicatePush(null, uid, "✅ 任务完成", "haixingdeMac-mini：修复3D动画卡顿")).toBe(false);
    expect(await isDuplicatePush(null, uid, "✅ 任务完成", "memento-65b88d53c382f-8eb4ed13：修复3D动画卡顿")).toBe(true);
    expect(await isDuplicatePush(null, uid, "✅ 任务完成", "haixingdeMac-mini：修复3D动画卡顿（期间 2 次危险操作）")).toBe(true);

    const ac = new AbortController();
    const stream = subscribeStream(owner.id, null, ac.signal);
    const readerPromise = readChunks(stream, 2, 300);

    const deps = { db: ctx.db, settings: ctx.settings, redis: () => null };
    const first = await notifyUser(deps, owner.id, "task", "构建完成", "全部通过");
    expect(first).toBe(true);

    const sseText = await readerPromise;
    ac.abort();
    expect(sseText).toContain("构建完成");
  });

  it("runHealthCheck alerts owners/admins only when DeepSeek balance is below threshold", async () => {
    const oldBase = process.env.MEMENTO_AI_BASE_URL;
    const oldKey = process.env.MEMENTO_AI_API_KEY;
    const oldThresh = process.env.MEMENTO_AI_BALANCE_ALERT;
    process.env.MEMENTO_AI_BASE_URL = "https://api.deepseek.com/v1";
    process.env.MEMENTO_AI_API_KEY = "sk-deepseek-test";
    process.env.MEMENTO_AI_BALANCE_ALERT = "20";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "8.50" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.spyOn(aiHealth, "claimAlert").mockResolvedValue(true);

    try {
      const res = await runHealthCheck({ db: ctx.db, settings: ctx.settings, redis: () => null });
      expect(res.balance_alerted).toBe(1); // owner only, not viewer
      expect(fetchSpy).toHaveBeenCalled();
    } finally {
      if (oldBase === undefined) delete process.env.MEMENTO_AI_BASE_URL;
      else process.env.MEMENTO_AI_BASE_URL = oldBase;
      if (oldKey === undefined) delete process.env.MEMENTO_AI_API_KEY;
      else process.env.MEMENTO_AI_API_KEY = oldKey;
      if (oldThresh === undefined) delete process.env.MEMENTO_AI_BALANCE_ALERT;
      else process.env.MEMENTO_AI_BALANCE_ALERT = oldThresh;
    }
  });
});

describe.skipIf(!TEST_REDIS || !TEST_DB)("notify deduplication shared across replicas (Redis + Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let redis: Redis;

  beforeAll(async () => {
    ctx = await setupApp();
    redis = new Redis(TEST_REDIS);
  });

  afterAll(async () => {
    await redis?.quit();
    await ctx?.sql.end();
  });

  it("shared Redis dedup suppresses identical notification within sliding window", async () => {
    const uid = crypto.randomUUID();
    expect(await isDuplicatePush(redis, uid, "跨副本标题", "跨副本内容")).toBe(false);
    expect(await isDuplicatePush(redis, uid, "跨副本标题", "跨副本内容")).toBe(true);
  });
});
