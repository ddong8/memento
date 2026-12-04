import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { withoutNul } from "../src/db/client";
import { askConversations, documents, machines, projects, tools } from "../src/db/pulled/schema";
import { etagMatches } from "../src/routes/ask-conversations";
import { cleanSessionId, deviceOs, reportedSessionId } from "../src/services/agent-ids";
import { clearDeviceReportsForTests, recordOwner, setDeviceCapabilities } from "../src/services/device-reports";
import * as notifyService from "../src/services/notify";
import { normalizePermissionMode } from "../src/services/scheduled-tasks";
import { handleWaitingQuestion } from "../src/services/task-alerts";
import { wsManager } from "../src/services/ws-manager";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_adversarial_challenger.py, test_acp_modes.py, test_agent_ids.py,
// test_permission_mode.py, test_p2p_lan.py, test_db_nul.py, test_round19_optimizations.py,
// test_round21_optimizations.py, test_round25_optimizations.py, and test_round27_optimizations.py.

describe("agent IDs, permission modes, NUL stripping, and ETag matching (pure)", () => {
  it("deviceOs, cleanSessionId, and reportedSessionId validate agent sessions accurately", () => {
    expect(deviceOs("haixingdeMac-mini.local (Darwin)")).toBe("macos");
    expect(deviceOs("DESKTOP-KR9IPP4 (Windows)")).toBe("windows");
    expect(deviceOs("vps3 (Linux)")).toBe("linux");

    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(cleanSessionId(uuid, "claude")).toBe(uuid);
    expect(cleanSessionId("not a session id with spaces", "claude")).toBeNull();
    expect(reportedSessionId(`some log\nsession id: ${uuid}\n`, "codex")).toBe(uuid);
  });

  it("normalizePermissionMode falls back to full on unknown/empty values", () => {
    expect(normalizePermissionMode("supervised")).toBe("supervised");
    expect(normalizePermissionMode(" AUTO_EDITS ")).toBe("auto_edits");
    expect(normalizePermissionMode("auto")).toBe("auto");
    expect(normalizePermissionMode("")).toBe("full");
    expect(normalizePermissionMode(null)).toBe("full");
    expect(normalizePermissionMode("yolo")).toBe("full");
  });

  it("withoutNul removes U+0000 in strings, arrays, and nested objects while keeping escaped backslashes", () => {
    const cleaned = withoutNul({
      text: "hello\u0000world",
      escaped: "C:\\\\Users\\\\Admin",
      nested: [{ a: "x\u0000y" }, "z\u0000"],
    });
    expect(cleaned).toEqual({
      text: "helloworld",
      escaped: "C:\\\\Users\\\\Admin",
      nested: [{ a: "xy" }, "z"],
    });
  });

  it("etagMatches supports weak ETags and comma-separated If-None-Match headers", () => {
    expect(etagMatches('W/"abc123"', '"abc123"')).toBe(true);
    expect(etagMatches('"other", W/"abc123"', '"abc123"')).toBe(true);
    expect(etagMatches('"different"', '"abc123"')).toBe(false);
    expect(etagMatches(undefined, '"abc123"')).toBe(false);
  });
});

describe.skipIf(!TEST_DB)("adversarial conversation bounds, pagination/ETag 304, P2P, ACP, waiting approval, and live-activity clear (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let macId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    macId = crypto.randomUUID();
    await ctx.db.insert(machines).values({
      id: macId,
      name: "mac-adv (Darwin)",
      collectorTokenHash: "tok-adv-mac",
      userId: user.id,
      lastHeartbeat: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearDeviceReportsForTests();
  });

  it("GET /api/ask/conversations validates limit (1..500) and offset (>=0) boundaries and never leaks 'memento-' label", async () => {
    for (const bad of ["limit=501", "limit=0", "limit=-1", "offset=-1", "limit=abc"]) {
      const r = await ctx.app.request(`/api/ask/conversations?${bad}`, { headers: auth });
      expect(r.status, bad).toBe(422);
    }

    await ctx.db.insert(askConversations).values({
      id: crypto.randomUUID(),
      userId: user.id,
      title: "边界测试对话",
      deviceId: "memento-",
      cwd: "/tmp",
      config: { execution_mode: "claude", device_name: "memento-" },
      turns: [],
    });

    for (const ok of ["limit=1", "limit=500", "offset=0", "offset=100000"]) {
      const r = await ctx.app.request(`/api/ask/conversations?${ok}`, { headers: auth });
      expect(r.status, ok).toBe(200);
    }

    const listRes = await ctx.app.request("/api/ask/conversations?limit=50", { headers: auth });
    const items = (await listRes.json()) as Array<{ device_name?: string | null; project_title?: string | null }>;
    for (const it of items) {
      expect(it.device_name).not.toBe("memento-");
      expect(it.project_title).not.toBe("memento-");
    }
  });

  it("GET /api/ask/conversations/:id supports ETag 304 fast path, tail slicing, and before cursor (including before=0)", async () => {
    const convId = crypto.randomUUID();
    const turns = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
    }));
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "分页对话",
      turns,
      messageCount: turns.length,
    });

    const page1 = await ctx.app.request(`/api/ask/conversations/${convId}?limit=4`, { headers: auth });
    expect(page1.status).toBe(200);
    const etag = page1.headers.get("etag");
    expect(etag).toBeTruthy();
    const b1 = (await page1.json()) as { turns: Array<{ content: string }>; total_turns: number; has_more: boolean; next_before?: number };
    expect(b1.total_turns).toBe(12);
    expect(b1.turns.map((t) => t.content)).toEqual(["msg-8", "msg-9", "msg-10", "msg-11"]);
    expect(b1.has_more).toBe(true);

    // 304 fast path with matching weak ETag
    const notMod = await ctx.app.request(`/api/ask/conversations/${convId}?limit=4`, {
      headers: { ...auth, "if-none-match": `W/${etag}` },
    });
    expect(notMod.status).toBe(304);

    // Cursor pagination before=8
    const page2 = await ctx.app.request(`/api/ask/conversations/${convId}?limit=4&before=8`, { headers: auth });
    expect(page2.status).toBe(200);
    const b2 = (await page2.json()) as { turns: Array<{ content: string }> };
    expect(b2.turns.map((t) => t.content)).toEqual(["msg-4", "msg-5", "msg-6", "msg-7"]);

    // before=0 returns empty slice cleanly
    const page0 = await ctx.app.request(`/api/ask/conversations/${convId}?limit=4&before=0`, { headers: auth });
    expect(page0.status).toBe(200);
    const b0 = (await page0.json()) as { turns: unknown[]; has_more: boolean };
    expect(b0.turns).toEqual([]);
    expect(b0.has_more).toBe(false);
  });

  it("GET /api/ask/conversations/:id returns 404 when a document UUID is not a conversation category", async () => {
    const pid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    await ctx.db.insert(projects).values({ id: pid, toolId: "claude_code", slug: "p-adv", title: "p-adv", visibility: "private" });
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      projectId: pid,
      machineId: macId,
      relativePath: "notes/not-a-conv.md",
      category: "memory",
      contentType: "markdown",
      title: "memory note",
      content: "hello",
      contentHash: "h-adv",
      fileSizeBytes: 5,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    const r = await ctx.app.request(`/api/ask/conversations/${docId}`, { headers: auth });
    expect(r.status).toBe(404);
  });

  it("GET /api/devices lists reported ACP agents and POST /api/devices/:id/p2p/offer handles offline/online devices", async () => {
    recordOwner(["tok-adv-mac", "mac-adv (Darwin)"], user.id);
    setDeviceCapabilities(["tok-adv-mac", "mac-adv (Darwin)"], {
      claude: { tool: "claude" },
      gemini: { tool: "gemini", protocol: "acp" },
      opencode: { tool: "opencode", protocol: "acp" },
      environment: {},
    });

    const listRes = await ctx.app.request("/api/devices", { headers: auth });
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as Array<{ name: string; acp_agents?: string[] }> | { devices: Array<{ name: string; acp_agents?: string[] }> };
    const list = Array.isArray(body) ? body : body.devices;
    const mac = list.find((d) => d.name.includes("mac-adv"));
    expect((mac?.acp_agents ?? []).sort()).toEqual(["gemini", "opencode"]);

    // Offline device -> 409; online device forwards SDP offer
    vi.spyOn(wsManager, "hasDevice").mockReturnValueOnce(false);
    expect((await ctx.app.request("/api/devices/tok-adv-mac/p2p/offer", json({ sdp: "v=0..." }, auth))).status).toBe(409);

    vi.spyOn(wsManager, "hasDevice").mockReturnValueOnce(true);
    vi.spyOn(wsManager, "requestP2pAnswer").mockResolvedValueOnce({ sdp: "v=0 answer" });
    const okP2p = await ctx.app.request("/api/devices/tok-adv-mac/p2p/offer", json({ sdp: "v=0 offer" }, auth));
    expect(okP2p.status).toBe(200);
    expect(await okP2p.json()).toMatchObject({ sdp: "v=0 answer" });
  });

  it("handleWaitingQuestion pushes waiting approvals/questions and ignores answered events", async () => {
    const spy = vi.spyOn(notifyService, "notifyUser").mockResolvedValue(true);
    const deps = { db: ctx.db, settings: ctx.settings, redis: () => null };
    await handleWaitingQuestion(deps, user.id, "t-1", {
      kind: "question",
      id: "r1:approval",
      approval: true,
      question: "运行命令：npm publish",
      status: "waiting",
    });
    await handleWaitingQuestion(deps, user.id, "t-1", {
      kind: "question",
      id: "r1:approval",
      status: "answered",
      answer: "允许",
    });
    await handleWaitingQuestion(deps, user.id, "t-1", {
      kind: "question",
      id: "r2:0",
      question: "用哪个包管理器？",
      status: "waiting",
    });
    expect(spy.mock.calls.map((c) => c[3])).toEqual(["需要你批准", "智能体在等你回答"]);
    expect(spy.mock.calls[0]?.[4]).toBe("运行命令：npm publish");
  });

  it("POST /api/notify/live-activity/clear clears registered live activities cleanly", async () => {
    const res = await ctx.app.request("/api/notify/live-activity/clear", { method: "POST", headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
  });
});
