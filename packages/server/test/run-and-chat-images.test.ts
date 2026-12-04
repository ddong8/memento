import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, machines } from "../src/db/pulled/schema";
import { AskRun, askRuns } from "../src/services/ask-runs";
import { appendConversationTurns, sanitizeTurnsForResponse } from "../src/services/ask-store";
import { runResponse } from "../src/services/ask-stream";
import {
  agentPath,
  deviceNamesImages,
  imageNames,
  keepChatImage,
  loadChatImage,
  prepareAgentImages,
  storageKey,
} from "../src/services/chat-images";
import {
  MEDIA_URL_PERIOD,
  mediaSignatureOk,
  signMediaUrl,
  storeImageB64,
} from "../src/services/storage";
import * as storage from "../src/services/storage";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_run_images.py, test_chat_images.py, and test_media_signed.py:
// 1) A run's summary carries signed /api/media/image/... links rather than raw base64 or /tmp paths.
// 2) Storing images gracefully falls back to inline data URIs when storage is down or hangs.
// 3) Chat images kept for the workbench use per-question unique names on 1.0.125+ daemons and are
//    served directly from storage without asking any device.
// 4) /api/media/image/* enforces HMAC signatures or authenticated access and private caching.

const PASTED = "data:image/png;base64," + Buffer.from("\x89PNG not really").toString("base64");
const STORED = "/api/media/image/images/ab/abcdef.png";
const NOW = 1_800_000_000;

function splitSigned(url: string): { path: string; exp: number; sig: string } {
  const u = new URL(url, "http://localhost");
  return {
    path: u.pathname,
    exp: Number(u.searchParams.get("exp")),
    sig: u.searchParams.get("sig") ?? "",
  };
}

describe("signed media URLs & chat image naming (pure)", () => {
  it("signed link lasts one to two weeks and is stable within a week", () => {
    const secret = "test-media-secret";
    const signed = signMediaUrl(STORED, secret, NOW);
    const { path, exp, sig } = splitSigned(signed);
    expect(path).toBe(STORED);
    expect(exp - NOW).toBeGreaterThanOrEqual(MEDIA_URL_PERIOD);
    expect(exp - NOW).toBeLessThanOrEqual(2 * MEDIA_URL_PERIOD);
    expect(signMediaUrl(STORED, secret, NOW + 60)).toBe(signed);

    const key = path.slice("/api/media/image/".length);
    expect(mediaSignatureOk(secret, key, exp, sig, NOW)).toBe(true);
    expect(mediaSignatureOk(secret, key, exp, sig, exp + 1)).toBe(false);
    expect(mediaSignatureOk(secret, key, exp + 1, sig, NOW)).toBe(false);
    expect(mediaSignatureOk(secret, "images/ab/other.png", exp, sig, NOW)).toBe(false);
    // With or without leading images/ prefix refers to the same image
    expect(mediaSignatureOk(secret, "ab/abcdef.png", exp, sig, NOW)).toBe(true);
  });

  it("leaves non-media values untouched", () => {
    for (const v of ["data:image/png;base64,AAAA", "https://example.com/x.png", null, 3] as const) {
      expect(signMediaUrl(v, "secret")).toBe(v);
    }
  });

  it("sanitizeTurnsForResponse signs stored links and keeps fallback data URIs", () => {
    const out = sanitizeTurnsForResponse(
      [{ role: "user", content: "看图", images: [STORED, PASTED] }],
      "secret-key",
    );
    expect(out[0]?.images?.[0]).toMatch(/^\/api\/media\/image\/images\/ab\/abcdef\.png\?exp=\d+&sig=/);
    expect(out[0]?.images?.[1]).toBe(PASTED);
  });

  it("each question gets its own image names on new devices and legacy names on old ones", () => {
    const a = imageNames(["webp", "png"], true);
    const b = imageNames(["webp"], true);
    expect(a[0]).toMatch(/^image_[0-9a-f]+_1\.webp$/);
    expect(a[1]).toMatch(/^image_[0-9a-f]+_2\.png$/);
    expect(a[0]).not.toBe(b[0]);
    expect(imageNames(["webp"], false)).toEqual(["image_1.webp"]);
  });

  it("storageKey only accepts valid chat image paths", () => {
    const conv = "40858dab-df70-409b-a1ee-ec51a8b50e7d";
    expect(storageKey("u1", `/tmp/memento_images/${conv}/image_abc_1.webp`)).toBe(
      `chat-images/u1/${conv}/image_abc_1.webp`,
    );
    expect(storageKey("u1", `/data2/memento/images/${conv}/image_1.PNG`)).toBe(
      `chat-images/u1/${conv}/image_1.png`,
    );
    for (const bad of [
      `/tmp/memento_images/${conv}/../../etc/passwd`,
      `/tmp/memento_images/${conv}/notes.md`,
      "/Users/x/Desktop/image_1.webp",
      `/tmp/memento_images/${conv}/sub/image_1.webp`,
    ]) {
      expect(storageKey("u1", bad), bad).toBeNull();
    }
    const generated = imageNames(["webp"], true)[0]!;
    expect(storageKey("u", agentPath("conv-1", generated))).not.toBeNull();
  });
});

describe.skipIf(!TEST_DB)("run images, chat images, and signed media routes (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let storageDir: string;

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), "memento-img-test-"));
    ctx = await setupApp();
    ctx.settings.storageDir = storageDir;
    user = await addUser(ctx.db);
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
  });

  afterAll(async () => {
    await ctx?.sql.end();
    await rm(storageDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.settings.storageDir = storageDir;
  });

  const deps = () => ({ settings: ctx.settings, db: ctx.db, redis: () => null });

  async function startCaptured(images: string[] | null | undefined, storeImagesTimeoutMs?: number) {
    let seenImages: string[] | undefined;
    const startSpy = vi.spyOn(askRuns, "start").mockImplementation(async (_deps, _conv, _u, _q, _f, opts) => {
      seenImages = opts?.images;
      return {
        stream: async function* () {
          /* empty */
        },
      } as unknown as AskRun;
    });
    await runResponse(
      deps(),
      crypto.randomUUID(),
      user,
      "看看这张图",
      null,
      async function* () {
        /* empty */
      },
      { images, storeImagesTimeoutMs },
    );
    expect(startSpy).toHaveBeenCalledOnce();
    return seenImages;
  }

  it("runResponse stores pasted images as /api/media/image/... links", async () => {
    const imgs = await startCaptured([PASTED]);
    expect(imgs).toHaveLength(1);
    expect(imgs![0]).toMatch(/^\/api\/media\/image\/images\/[0-9a-f]{2}\/[0-9a-f]+\.png$/);
  });

  it("runResponse keeps pasted data URI when storage is unavailable", async () => {
    ctx.settings.storageDir = "";
    ctx.settings.s3Endpoint = "";
    const imgs = await startCaptured([PASTED]);
    expect(imgs).toEqual([PASTED]);
  });

  it("runResponse keeps pasted data URI when storing hangs past timeout", async () => {
    vi.spyOn(storage, "storeImageB64").mockImplementation(
      () => new Promise<string>(() => {
        /* intentionally unresolved */
      }),
    );
    const imgs = await startCaptured([PASTED], 30);
    expect(imgs).toEqual([PASTED]);
  });

  it("runResponse without images skips storage completely", async () => {
    const spy = vi.spyOn(storage, "storeImageB64");
    const imgs = await startCaptured(null);
    expect(imgs).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("AskRun.summary() hands out signed links and keeps inline data URIs untouched", () => {
    const run = new AskRun(deps(), askRuns, {
      conversationId: crypto.randomUUID(),
      userId: user.id,
      question: "看图",
      images: ["/api/media/image/images/ab/abc.jpg", PASTED],
    });
    const [link, inline] = run.summary().images;
    expect(link).toMatch(/^\/api\/media\/image\/images\/ab\/abc\.jpg\?exp=\d+&sig=/);
    expect(inline).toBe(PASTED);
  });

  it("appendConversationTurns persists /api/media/image/... links that GET conversation returns signed", async () => {
    const convId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: convId, userId: user.id, title: "图片测试", turns: [] });
    await appendConversationTurns(ctx.db, convId, {
      settings: ctx.settings,
      userId: user.id,
      question: "看这张图",
      answer: "收到了",
      images: [PASTED],
    });
    const res = await ctx.app.request(`/api/ask/conversations/${convId}`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { turns: Array<{ role: string; images?: string[] }> };
    const imgUrl = body.turns[0]?.images?.[0] ?? "";
    expect(imgUrl).toMatch(/^\/api\/media\/image\/images\/[0-9a-f]{2}\/[0-9a-f]+\.png\?exp=\d+&sig=/);
    // And an unauthenticated <img> tag can fetch that signed link directly
    const imgRes = await ctx.app.request(imgUrl);
    expect(imgRes.status).toBe(200);
    expect(Buffer.from(await imgRes.arrayBuffer()).toString()).toBe("\x89PNG not really");
  });

  it("prepareAgentImages reads back stored /api/media/image/... links (including signed ones) for retries", async () => {
    const storedUrl = await storeImageB64(ctx.settings, PASTED);
    const signedUrl = signMediaUrl(storedUrl, ctx.settings.secretKey);
    const prepared = await prepareAgentImages(ctx.settings, ctx.db, user.id, "conv-retry", "auto", [signedUrl]);
    expect(prepared.data).toHaveLength(1);
    expect(prepared.data[0]).toMatch(/^data:image\/png;base64,/);
    expect(prepared.names).toEqual(["image_1.png"]);
    expect(prepared.note).toContain("/tmp/memento_images/conv-retry/image_1.png");
  });

  it("deviceNamesImages requires all matching machines to be >= 1.0.125", async () => {
    await ctx.db.insert(machines).values([
      { id: crypto.randomUUID(), name: "new-mac", collectorTokenHash: "tok-new-mac", collectorVersion: "1.0.125", userId: user.id },
      { id: crypto.randomUUID(), name: "newer-mac", collectorTokenHash: "tok-newer-mac", collectorVersion: "1.1.0", userId: user.id },
      { id: crypto.randomUUID(), name: "old-mac", collectorTokenHash: "tok-old-mac", collectorVersion: "1.0.124", userId: user.id },
      { id: crypto.randomUUID(), name: "mixed-host (Mac)", collectorTokenHash: "tok-mix-1", collectorVersion: "1.0.125", userId: user.id },
      { id: crypto.randomUUID(), name: "mixed-host (Linux)", collectorTokenHash: "tok-mix-2", collectorVersion: "1.0.117", userId: user.id },
    ]);
    expect(await deviceNamesImages(ctx.db, "tok-new-mac")).toBe(true);
    expect(await deviceNamesImages(ctx.db, "tok-newer-mac")).toBe(true);
    expect(await deviceNamesImages(ctx.db, "tok-old-mac")).toBe(false);
    expect(await deviceNamesImages(ctx.db, "mixed-host")).toBe(false);
    expect(await deviceNamesImages(ctx.db, "nonexistent-device")).toBe(false);
    expect(await deviceNamesImages(ctx.db, "auto")).toBe(false);
  });

  it("GET /api/devices/auto/files/stream serves kept chat image without asking any device, isolated per user", async () => {
    const conv = "conv-kept-1";
    const name = "image_abc_1.webp";
    const path = `/tmp/memento_images/${conv}/${name}`;
    expect(await keepChatImage(ctx.settings, user.id, conv, name, Buffer.from("RIFFwebp"))).toBe(true);

    const askDevice = vi.spyOn(wsManager, "requestDevice").mockImplementation(() => {
      throw new Error("should not ask any device");
    });

    const res = await ctx.app.request(
      `/api/devices/auto/files/stream?path=${encodeURIComponent(path)}&filename=${name}`,
      { headers: auth },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("RIFFwebp");
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(askDevice).not.toHaveBeenCalled();

    // Another user cannot read this user's kept chat image
    expect(await loadChatImage(ctx.settings, crypto.randomUUID(), path)).toBeNull();
  });

  it("GET /api/media/image/* requires a valid signature or signed-in user", async () => {
    const storedUrl = await storeImageB64(ctx.settings, PASTED);
    const signedUrl = signMediaUrl(storedUrl, ctx.settings.secretKey);

    const ok = await ctx.app.request(signedUrl);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe("\x89PNG not really");
    expect(ok.headers.get("cache-control")).toContain("private");

    expect((await ctx.app.request(storedUrl)).status).toBe(403);

    const { path, exp } = splitSigned(signedUrl);
    expect((await ctx.app.request(`${path}?exp=${exp}&sig=00000000000000000000000000000000`)).status).toBe(403);
    expect((await ctx.app.request(storedUrl, { headers: { authorization: "Bearer not-a-token" } })).status).toBe(401);
    expect((await ctx.app.request(storedUrl, { headers: auth })).status).toBe(200);
  });
});
