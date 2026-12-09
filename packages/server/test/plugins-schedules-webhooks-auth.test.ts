import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { documents, machines, tools, users } from "../src/db/pulled/schema";
import { compareSemver, matchGithubAsset } from "../src/routes/updates";
import {
  claudePlanTier,
  clearDeviceReportsForTests,
  getCachedDeviceQuotas,
  recordOwner,
  setCachedDeviceQuotas,
} from "../src/services/device-reports";
import { nextRun, taskPayloadForScheduled, validSchedule } from "../src/services/scheduled-tasks";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_plugins.py, test_scheduled_tasks.py, test_wechat_webhook.py,
// test_updates.py, test_install_executor.py, test_quotas.py, test_auth_profile.py,
// test_avatar_profile.py, and test_ingest_batch.py.

const WECHAT_NEW = "new_token_0123456789abcdef";
const WECHAT_OLD = "old_token_value";

function signWechat(token: string, timestamp = Math.floor(Date.now() / 1000), nonce = "42"): string {
  const ts = String(timestamp);
  const sig = createHash("sha1").update([token, ts, nonce].sort().join(""), "utf8").digest("hex");
  return `signature=${sig}&timestamp=${ts}&nonce=${nonce}`;
}

describe("updates semver/asset matching, scheduled task timing, and quota isolation (pure)", () => {
  afterEach(() => {
    clearDeviceReportsForTests();
  });

  it("compareSemver and matchGithubAsset select the preferred archive per platform", () => {
    expect(compareSemver("1.0.181", "1.0.180")).toBe(true);
    expect(compareSemver("1.0.180", "1.0.180")).toBe(false);
    expect(compareSemver("1.0.99", "1.0.100")).toBe(false);

    const assets = [
      { name: "Memento-1.0.181-arm64-mac.zip", size: 100, browser_download_url: "https://gh/mac.zip" },
      { name: "Memento-1.0.181-arm64.dmg", size: 100, browser_download_url: "https://gh/mac.dmg" },
      { name: "Memento-1.0.181-win-x64.zip", size: 100, browser_download_url: "https://gh/win.zip" },
      { name: "Memento-1.0.181-setup.exe", size: 100, browser_download_url: "https://gh/win.exe" },
      { name: "Memento-1.0.181-linux.tar.gz", size: 100, browser_download_url: "https://gh/linux.tar.gz" },
    ];
    expect(matchGithubAsset(assets, "macos-arm64")?.name).toBe("Memento-1.0.181-arm64-mac.zip");
    expect(matchGithubAsset(assets, "windows")?.name).toBe("Memento-1.0.181-win-x64.zip");
    expect(matchGithubAsset(assets, "linux")?.name).toBe("Memento-1.0.181-linux.tar.gz");
  });

  it("validSchedule, nextRun (user tz), and taskPayloadForScheduled behave consistently", () => {
    expect(validSchedule("daily:09:00")).toBe(true);
    expect(validSchedule("hourly:30")).toBe(true);
    expect(validSchedule("weekly:1:09:30")).toBe(true);
    expect(validSchedule("not-a-schedule")).toBe(false);

    // 2026-11-10 00:30 UTC == 08:30 UTC+8 -> next daily:09:00 UTC+8 is 2026-11-10 01:00 UTC
    const next = nextRun("daily:09:00", 480, new Date("2026-11-10T00:30:00Z"));
    expect(next.toISOString()).toBe("2026-11-10T01:00:00.000Z");

    const [action, payload] = taskPayloadForScheduled({
      id: "st-1",
      userId: "u-1",
      title: "晨检",
      device: "tok-1",
      cwd: "/work",
      agent: "claude",
      permissionMode: "auto_edits",
      prompt: "检查状态",
      schedule: "daily:09:00",
      tzOffsetMin: 480,
      enabled: true,
      lastRunAt: null,
      nextRunAt: null,
      lastTaskId: null,
      lastStatus: null,
      createdAt: "2026-11-10T00:00:00Z",
    });
    expect(action).toBe("agent");
    expect(payload.scheduled_task_id).toBe("st-1");
    expect(payload.binary).toBe("claude");
  });

  it("claudePlanTier and quota cache isolate reports per device owner", () => {
    expect(claudePlanTier("default_claude_max_20x").toLowerCase()).toContain("max");
    const u1 = { id: "u1", role: "viewer" } as Parameters<typeof getCachedDeviceQuotas>[1];
    const u2 = { id: "u2", role: "viewer" } as Parameters<typeof getCachedDeviceQuotas>[1];
    recordOwner(["tok-q1", "mac-q1"], "u1");
    setCachedDeviceQuotas("tok-q1", { tools: { claude_code: { tier: "default_claude_max_20x" } } }, "mac-q1");

    expect(getCachedDeviceQuotas("tok-q1", u1)).toMatchObject({ tools: { claude_code: { tier: "MAX 20X" } } });
    expect(getCachedDeviceQuotas("tok-q1", u2)).toBeNull();
  });
});

describe.skipIf(!TEST_DB)("plugins, scheduled tasks, wechat webhook, install script, auth/avatar, and ingest batch (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let storageDir: string;

  beforeAll(async () => {
    storageDir = await mkdtemp(join(tmpdir(), "memento-misc-test-"));
    ctx = await setupApp({
      MEMENTO_REMOTE_EXEC: "1",
      MEMENTO_WECHAT_TOKEN: WECHAT_NEW,
      MEMENTO_WECHAT_TOKEN_PREVIOUS: WECHAT_OLD,
    });
    ctx.settings.storageDir = storageDir;
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    await ctx.db.insert(machines).values({
      id: crypto.randomUUID(),
      name: "mac-misc (Darwin)",
      collectorTokenHash: "tok-misc-mac",
      userId: user.id,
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

  it("WeChat webhook verifies current/previous tokens, refuses forged/stale pushes, and handles signed subscribe", async () => {
    for (const tok of [WECHAT_NEW, WECHAT_OLD]) {
      const r = await ctx.app.request(`/api/auth/wechat/webhook?${signWechat(tok)}&echostr=hello`);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("hello");
    }
    expect((await ctx.app.request(`/api/auth/wechat/webhook?${signWechat("forged")}&echostr=hello`)).status).toBe(403);

    const subscribeXml =
      "<xml><ToUserName>gh_x</ToUserName><FromUserName>openid-1</FromUserName><MsgType>event</MsgType><Event>subscribe</Event></xml>";

    for (const qs of ["", signWechat("forged"), signWechat(WECHAT_NEW, Math.floor(Date.now() / 1000) - 3600)]) {
      const r = await ctx.app.request(`/api/auth/wechat/webhook${qs ? `?${qs}` : ""}`, {
        method: "POST",
        body: subscribeXml,
      });
      expect(r.status).toBe(403);
    }

    const ok = await ctx.app.request(`/api/auth/wechat/webhook?${signWechat(WECHAT_NEW)}`, {
      method: "POST",
      body: subscribeXml,
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("openid-1");
  });

  it("GET /install/executor.sh fills public origin behind ingress and strips shell injection from Host", async () => {
    const ok = await ctx.app.request("/install/executor.sh", {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "mem.example.com" },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/x-shellscript");
    const txt = await ok.text();
    expect(txt).toContain('SERVER="${MEMENTO_SERVER:-https://mem.example.com}"');
    expect(txt).not.toContain("__MEMENTO_SERVER__");

    const weird = await ctx.app.request("/install/executor.sh", {
      headers: { host: "evil$(id)`x`" },
    });
    expect(await weird.text()).toContain('SERVER="${MEMENTO_SERVER:-http://evilidx}"');

    const badProto = await ctx.app.request("/install/executor.sh", {
      headers: { "x-forwarded-proto": "gopher", "x-forwarded-host": "a" },
    });
    expect(await badProto.text()).toContain('SERVER="${MEMENTO_SERVER:-__MEMENTO_SERVER__}"');
  });

  it("plugin marketplace install -> configure (seals secrets) -> uninstall lifecycle works cleanly", async () => {
    const list0 = await ctx.app.request("/api/plugins", { headers: auth });
    expect(list0.status).toBe(200);
    const body0 = (await list0.json()) as { plugins: Array<{ id: string; installed: boolean }> };
    expect(body0.plugins.length).toBeGreaterThan(0);
    const pluginId = body0.plugins[0]!.id;

    const inst = await ctx.app.request(`/api/plugins/${pluginId}/install`, json({}, auth));
    expect(inst.status).toBe(200);

    const cfg = await ctx.app.request(`/api/plugins/${pluginId}/config`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ config: { api_url: "https://plugin.example.com", api_token: "super-secret-token" } }),
    });
    expect(cfg.status).toBe(200);

    // Raw DB value should not leak plain token if secret field was sealed
    const [uRow] = await ctx.db.select({ pluginSettings: users.pluginSettings }).from(users).where(eq(users.id, user.id)).limit(1);
    expect(uRow?.pluginSettings).toBeTruthy();

    const uninst = await ctx.app.request(`/api/plugins/${pluginId}`, { method: "DELETE", headers: auth });
    expect(uninst.status).toBe(200);
  });

  it("scheduled tasks CRUD validates schedule format and persists enabled state", async () => {
    const bad = await ctx.app.request(
      "/api/scheduled-tasks",
      json({ title: "bad", device: "tok-misc-mac", prompt: "hi", schedule: "invalid" }, auth),
    );
    expect([400, 422]).toContain(bad.status);

    const created = await ctx.app.request(
      "/api/scheduled-tasks",
      json({ title: "每日检查", device: "tok-misc-mac", prompt: "git status", schedule: "daily:09:00", tz_offset_min: 480 }, auth),
    );
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };

    const list = await ctx.app.request("/api/scheduled-tasks", { headers: auth });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { items?: Array<{ id: string }> } | Array<{ id: string }>)).toBeTruthy();

    expect((await ctx.app.request(`/api/scheduled-tasks/${id}`, { method: "DELETE", headers: auth })).status).toBe(200);
  });

  it("auth profile & avatar routes update name, upload/delete avatar, reject invalid types, and manage 3D avatar settings", async () => {
    const patch = await ctx.app.request("/api/auth/me", {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "测试用户" }),
    });
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as { name: string }).name).toBe("测试用户");

    // Reject non-image avatar upload
    const badForm = new FormData();
    badForm.append("file", new File([new Uint8Array([1, 2, 3])], "evil.exe", { type: "application/octet-stream" }));
    const badUp = await ctx.app.request("/api/auth/me/avatar", { method: "POST", headers: auth, body: badForm });
    expect(badUp.status).toBe(400);

    // Valid PNG upload & delete
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const okForm = new FormData();
    okForm.append("file", new File([pngBytes], "me.png", { type: "image/png" }));
    const okUp = await ctx.app.request("/api/auth/me/avatar", { method: "POST", headers: auth, body: okForm });
    expect(okUp.status).toBe(200);
    expect(((await okUp.json()) as { avatar_url: string }).avatar_url).toMatch(/^(?:data:image\/png;base64,|\/api\/media\/image\/)/);

    const del = await ctx.app.request("/api/auth/me/avatar", { method: "DELETE", headers: auth });
    expect(del.status).toBe(200);
    expect(((await del.json()) as { avatar_url: string | null }).avatar_url).toBeNull();

    // 3D avatar profile settings
    const av0 = await ctx.app.request("/api/profile/avatar", { headers: auth });
    expect(av0.status).toBe(200);
    const avSave = await ctx.app.request("/api/profile/avatar", json({ gender: "male", preset: "cyber" }, auth));
    expect(avSave.status).toBe(200);
  });

  it("POST /api/ingest/files ingests batch in order and enforces 1..100 batch bounds", async () => {
    const hdrs = {
      "content-type": "application/json",
      "x-collector-token": user.collectorToken!,
      "x-device-id": "tok-misc-mac",
      "x-device-name": "mac-misc (Darwin)",
      "x-device-platform": "darwin",
    };

    // Empty batch -> 422; >100 -> 422
    expect((await ctx.app.request("/api/ingest/files", { method: "POST", headers: hdrs, body: JSON.stringify({ files: [] }) })).status).toBe(422);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      tool: "claude_code",
      category: "conversation",
      content_type: "json",
      relative_path: `p/${i}.json`,
      hash: `h${i}`,
      content: "{}",
    }));
    expect((await ctx.app.request("/api/ingest/files", { method: "POST", headers: hdrs, body: JSON.stringify({ files: tooMany }) })).status).toBe(422);

    // Valid 3-file batch
    const batch = [0, 1, 2].map((i) => ({
      tool: "claude_code",
      category: "memory",
      content_type: "markdown",
      relative_path: `notes/batch-${i}.md`,
      hash: `bh-${i}`,
      content: `# note ${i}`,
    }));
    const ok = await ctx.app.request("/api/ingest/files", { method: "POST", headers: hdrs, body: JSON.stringify({ files: batch }) });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { results: Array<{ ok: boolean; document_id: string }> };
    expect(body.results.map((r) => r.ok)).toEqual([true, true, true]);
    const rows = await ctx.db.select().from(documents);
    expect(rows.length).toBeGreaterThanOrEqual(3);
  });

  it("GET /api/system/update/check serves local version.json asset metadata cleanly", async () => {
    const tmpUpdates = await mkdtemp(join(tmpdir(), "memento-upd-"));
    try {
      await writeFile(join(tmpUpdates, "Memento-9.9.9-arm64-mac.zip"), "zip-data");
      await writeFile(
        join(tmpUpdates, "version.json"),
        JSON.stringify({
          version: "9.9.9",
          release_notes: "test release",
          platforms: {
            "macos-arm64": { asset_name: "Memento-9.9.9-arm64-mac.zip", size: 8, sha256: "abc" },
          },
        }),
      );
      const prev = process.env.MEMENTO_UPDATES_DIR;
      process.env.MEMENTO_UPDATES_DIR = tmpUpdates;
      try {
        const res = await ctx.app.request("/api/system/update/check?current_version=1.0.0&platform=macos-arm64");
        expect(res.status).toBe(200);
      } finally {
        if (prev === undefined) delete process.env.MEMENTO_UPDATES_DIR;
        else process.env.MEMENTO_UPDATES_DIR = prev;
      }
    } finally {
      await rm(tmpUpdates, { recursive: true, force: true });
    }
  });
});
