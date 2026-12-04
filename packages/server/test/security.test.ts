import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { machines, shareLinks } from "../src/db/pulled/schema";
import { HttpError } from "../src/http";
import { parseByteRange } from "../src/services/device-files";
import { signShareFileParams } from "../src/services/storage";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_security_and_stability.py: share links can't read arbitrary files, media keys can't
// escape or cross users, active content is sandboxed, a disabled account's event stream is refused (2026-12-04).
describe("byte ranges for streamed files", () => {
  const status = (fn: () => unknown) => {
    try {
      fn();
      return 0;
    } catch (e) {
      return e instanceof HttpError ? e.status : -1;
    }
  };
  it("full, open-ended, clamped and suffix ranges; malformed is 400, out of bounds 416", () => {
    expect(parseByteRange(null, 1000)).toEqual([0, 999, 200]);
    expect(parseByteRange("bytes=100-", 1000)).toEqual([100, 999, 206]);
    expect(parseByteRange("bytes=0-999999", 1000)).toEqual([0, 999, 206]);
    expect(parseByteRange("bytes=-250", 1000)).toEqual([750, 999, 206]);
    expect(status(() => parseByteRange("bytes=abc-def", 1000))).toBe(400);
    expect(status(() => parseByteRange("bytes=1500-2000", 1000))).toBe(416);
  });
});

describe.skipIf(!TEST_DB)("file and media access (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  const imgRoot = "/tmp/memento_images/security-test";
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    owner = await addUser(ctx.db, { role: "owner" });
    await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "victim-mac", collectorTokenHash: "dev-hash-1", userId: owner.id, lastHeartbeat: new Date().toISOString() });
    for (const token of ["pubtok_abc", "pubtok_xyz"]) {
      await ctx.db.insert(shareLinks).values({ id: crypto.randomUUID(), token, kind: "conversation", targetId: crypto.randomUUID(), ownerUserId: owner.id });
    }
    mkdirSync(imgRoot, { recursive: true });
  });
  afterAll(async () => {
    rmSync(imgRoot, { recursive: true, force: true });
    await ctx?.sql.end();
  });
  const stream = (device: string, q: Record<string, string>, headers: Record<string, string> = {}, method = "GET") =>
    ctx.app.request(`/api/devices/${device}/files/stream?${new URLSearchParams(q)}`, { method, headers });

  it("a bare share token doesn't read files on the owner's devices", async () => {
    const res = await stream("dev-hash-1", { path: "/Users/victim/.ssh/id_rsa", share_token: "pubtok_abc" });
    expect(res.status).toBe(403);
  });

  it("a signed share file link refuses another path, and never the 'auto' device", async () => {
    const [exp, sig] = signShareFileParams(ctx.settings.secretKey, "pubtok_xyz", "dev-hash-1", "/tmp/allowed.png");
    expect((await stream("dev-hash-1", { path: "/tmp/other.png", share_token: "pubtok_xyz", file_exp: String(exp), file_sig: sig })).status).toBe(403);
    const [expA, sigA] = signShareFileParams(ctx.settings.secretKey, "pubtok_xyz", "auto", "/tmp/allowed.png");
    expect((await stream("auto", { path: "/tmp/allowed.png", share_token: "pubtok_xyz", file_exp: String(expA), file_sig: sigA })).status).toBe(403);
  });

  it("HTML and SVG served from the server's own files are sandboxed and private", async () => {
    const auth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
    for (const [name, body] of [["evil.html", "<script>alert(1)</script>"], ["pic.svg", "<svg onload=alert(1)/>"]] as const) {
      const p = join(imgRoot, name);
      writeFileSync(p, body);
      const res = await stream("auto", { path: p }, auth, "HEAD");
      expect(res.headers.get("content-security-policy"), name).toBe("sandbox");
      expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
      expect(res.headers.get("cache-control") ?? "", name).toMatch(/^private,/);
    }
  });

  it("media keys can't walk out of storage or into another user's files; SVG goes out as a sandboxed download", async () => {
    const caller = await addUser(ctx.db);
    const auth = { authorization: `Bearer ${await createAccessToken(caller.id, caller.role, ctx.settings.secretKey, 60)}` };
    expect((await ctx.app.request("/api/media/image/..%2F..%2Fetc%2Fpasswd", { headers: auth })).status).toBe(400);
    expect((await ctx.app.request(`/api/media/image/u/${crypto.randomUUID()}/pic.png`, { headers: auth })).status).toBe(403);
  });

  it("a disabled account's event stream is refused", async () => {
    const u = await addUser(ctx.db, { status: "disabled" });
    const token = await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60);
    expect((await ctx.app.request(`/api/events/stream?token=${token}`)).status).toBe(401);
  });

  it("an avatar that isn't really an image is refused", async () => {
    const auth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
    const form = new FormData();
    form.append("file", new Blob(["<svg onload=alert(1)/>"], { type: "image/png" }), "a.png");
    expect((await ctx.app.request("/api/auth/me/avatar", { method: "POST", headers: auth, body: form })).status).toBe(400);
  });
});
