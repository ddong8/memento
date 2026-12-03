import { gzipSync } from "node:zlib";

import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";

import { gzipRequest } from "../src/gzip-request";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_gzip_request.py: collectors gzip their uploads from 8 KB on (a log slice to about
// a sixth; the public entry's uplink is about 400 KB/s). The TS port had lost this: every compressed upload got
// 422 and the daemon fell back to plain bodies for an hour at a time (2026-12-04).
function app(maxBytes?: number) {
  const a = new Hono();
  a.use("*", gzipRequest(maxBytes));
  a.post("/echo", async (c) => c.json({ payload: await c.req.json(), length: c.req.header("content-length") ?? null, encoding: c.req.header("content-encoding") ?? null }));
  return a;
}
const post = (a: Hono, body: Uint8Array | string, headers: Record<string, string> = {}) =>
  a.request("/echo", { method: "POST", body, headers: { "content-type": "application/json", ...headers } });

describe("gzip-compressed request bodies", () => {
  it("a compressed body reaches the route inflated", async () => {
    const raw = JSON.stringify({ content: "第一行\n".repeat(5000) });
    const res = await post(app(), gzipSync(raw), { "content-encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ payload: JSON.parse(raw), length: String(Buffer.byteLength(raw)), encoding: null });
  });

  it("a plain body is left as it is", async () => {
    const raw = JSON.stringify({ content: "plain" });
    const res = await post(app(), raw);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { payload: unknown }).payload).toEqual({ content: "plain" });
  });

  it("a body past the limit once inflated is turned down", async () => {
    const raw = JSON.stringify({ content: "x".repeat(5000) });
    expect((await post(app(4000), gzipSync(raw), { "content-encoding": "gzip" })).status).toBe(413);
    expect((await post(app(Buffer.byteLength(raw)), gzipSync(raw), { "content-encoding": "gzip" })).status).toBe(200);
  });

  it("a body that is not gzip, or is cut short, is a bad request", async () => {
    const raw = JSON.stringify({ content: "x".repeat(5000) });
    expect((await post(app(), raw, { "content-encoding": "gzip" })).status).toBe(400);
    expect((await post(app(), gzipSync(raw).subarray(0, -20), { "content-encoding": "gzip" })).status).toBe(400);
  });
});

describe.skipIf(!TEST_DB)("a device's compressed upload through the whole app (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("stores what a gzip-compressed device log says, as the daemon sends it", async () => {
    ctx = await setupApp();
    const u = await addUser(ctx.db);
    const lines = Array.from({ length: 400 }, (_, i) => `[10:${String(i % 60).padStart(2, "0")}:00] 第 ${i} 行：WebSocket closed by server (code: 1006)`);
    const body = gzipSync(JSON.stringify({ lines }));
    expect(body.length).toBeLessThan(JSON.stringify({ lines }).length / 4);
    const headers = { "x-collector-token": u.collectorToken!, "x-device-id": "gz-dev", "x-device-name": "GZ (Windows)", "x-device-platform": "Windows", "content-type": "application/json", "content-encoding": "gzip" };
    const res = await ctx.app.request("/api/ingest/device-log", { method: "POST", body, headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", lines: 400 });
  });
});
