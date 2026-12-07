import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { LOGIN_MAX_PER_ACCOUNT, REGISTER_MAX_PER_IP, TOKEN_EXCHANGE_MAX_PER_IP } from "../src/routes/auth";
import { askConversations, deviceTasks, machines } from "../src/db/pulled/schema";
import { settleLostTasks } from "../src/routes/tasks";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Route and database behaviour the Python server's tests pinned (server/tests at 05e94ed6^), ported to run against
// the TS routes on a real Postgres. The TS port shipped with tests for pure functions mostly; these are the
// requests a page or a device makes every day (2026-12-04).
describe.skipIf(!TEST_DB)("ported from the Python server's route tests (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    owner = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  const get = (path: string, headers: Record<string, string> = {}) => ctx.app.request(path, { headers: { ...auth, ...headers } });

  // test_task_list_payload.py
  describe("task list and detail", () => {
    it("the list drops the injected context and shortens the prompt; the detail keeps the whole payload", async () => {
      const payload = { prompt: "p".repeat(5000), system_prompt_append: "s".repeat(20000), cwd: "/repo", model: "opus" };
      const id = crypto.randomUUID();
      await ctx.db.insert(deviceTasks).values({ id, deviceId: "d1", userId: owner.id, action: "agent", status: "succeeded", payload, timeoutSeconds: 600 });
      const list = (await (await get("/api/tasks")).json()) as { id: string; payload: Record<string, unknown> }[];
      const row = list.find((t) => t.id === id)!;
      expect(row.payload.system_prompt_append).toBeUndefined();
      expect(String(row.payload.prompt).length).toBeLessThan(5000);
      expect(String(row.payload.prompt).startsWith("p".repeat(100))).toBe(true);
      expect([row.payload.cwd, row.payload.model]).toEqual(["/repo", "opus"]);
      const detail = (await (await get(`/api/tasks/${id}`)).json()) as { payload: unknown };
      expect(detail.payload).toEqual(payload);
    });

    it("another user's task is not found", async () => {
      const other = await addUser(ctx.db);
      const id = crypto.randomUUID();
      await ctx.db.insert(deviceTasks).values({ id, deviceId: "d1", userId: other.id, action: "shell", status: "queued", payload: { command: "ls" }, timeoutSeconds: 60 });
      const viewer = await addUser(ctx.db);
      const token = await createAccessToken(viewer.id, viewer.role, ctx.settings.secretKey, 60);
      expect((await ctx.app.request(`/api/tasks/${id}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    });

    it("a NUL in what a task is given is dropped before it is written (Postgres refuses it in jsonb)", async () => {
      const [m] = await ctx.db
        .insert(machines)
        .values({ id: crypto.randomUUID(), name: "nul-dev", collectorTokenHash: "nul-dev", userId: owner.id, lastHeartbeat: new Date().toISOString() })
        .returning();
      const res = await ctx.app.request(`/api/tasks/dispatch/${m!.id}`, json({ action: "shell", payload: { command: "echo a\u0000b" }, timeout_seconds: 60 }, auth));
      expect(res.status).toBeLessThan(300);
      const { id } = (await res.json()) as { id: string };
      const [t] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, id));
      expect((t!.payload as { command: string }).command).toBe("echo ab");
    });
  });

  // test_lost_tasks.py
  describe("tasks cut off by a restart of the device's app", () => {
    const deps = () => ({ settings: ctx.settings, db: ctx.db, redis: () => null }) as never;
    const running = async (deviceId: string, minutesAgo: number) => {
      const id = crypto.randomUUID();
      const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      await ctx.db.insert(deviceTasks).values({ id, deviceId, userId: owner.id, action: "agent", status: "running", payload: { prompt: "x" }, timeoutSeconds: 7200, createdAt: at, dispatchedAt: at });
      return id;
    };

    it("ends only the tasks the daemon no longer has, sent before it started, with the reason", async () => {
      const lost = await running("lost-dev", 30);
      const alive = await running("lost-dev", 30);
      const fresh = await running("lost-dev", 0); // sent after the daemon started: not judged
      const ended = await settleLostTasks(deps(), "lost-dev", { task_ids: [alive], uptime_ms: 60_000 });
      expect(ended).toEqual([lost]);
      const rows = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.deviceId, "lost-dev"));
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[lost]!.status).toBe("failed");
      expect(byId[lost]!.error).toContain("重启");
      expect([byId[alive]!.status, byId[fresh]!.status]).toEqual(["running", "running"]);
    });

    it("ignores a report without a usable uptime", async () => {
      await running("lost-dev-2", 30);
      for (const data of [{ task_ids: [] }, { uptime_ms: "x" }, { uptime_ms: -5 }, { uptime_ms: 1e15 }]) {
        expect(await settleLostTasks(deps(), "lost-dev-2", data)).toEqual([]);
      }
    });
  });

  // test_rate_limit.py / test_security_and_stability.py
  // Each login checks a password hash: tens of them take seconds on a CI runner
  describe("attempt limits", () => {
    const login = (email: string, password: string, ip: string) => ctx.app.request("/api/auth/login", json({ email, password }, { "x-real-ip": ip }));

    it("a successful login clears the account's counter: a fresh allowance, not one left", async () => {
      const u = await addUser(ctx.db);
      for (let i = 0; i < LOGIN_MAX_PER_ACCOUNT - 1; i++) expect((await login(u.email, "wrong", "203.0.113.21")).status).toBe(401);
      expect((await login(u.email, "pass-123456", "203.0.113.21")).status).toBe(200);
      for (let i = 0; i < LOGIN_MAX_PER_ACCOUNT - 1; i++) expect((await login(u.email, "wrong", "203.0.113.21")).status).toBe(401);
    }, 30_000);

    it("registration counts every attempt per address; another address is unaffected", async () => {
      const body = { email: owner.email, password: "pass-123456" };
      for (let i = 0; i < REGISTER_MAX_PER_IP; i++) {
        expect((await ctx.app.request("/api/auth/register", json(body, { "x-real-ip": "203.0.113.9" }))).status).toBe(400);
      }
      expect((await ctx.app.request("/api/auth/register", json(body, { "x-real-ip": "203.0.113.9" }))).status).toBe(429);
      expect((await ctx.app.request("/api/auth/register", json(body, { "x-real-ip": "203.0.113.10" }))).status).toBe(400);
    }, 30_000);

    it("token exchange with wrong tokens is limited per address", async () => {
      const ex = (ip: string) => ctx.app.request("/api/auth/token-exchange", { method: "POST", headers: { "x-collector-token": "not-a-token", "x-real-ip": ip } });
      for (let i = 0; i < TOKEN_EXCHANGE_MAX_PER_IP; i++) expect((await ex("198.51.100.77")).status).toBe(401);
      const locked = await ex("198.51.100.77");
      expect(locked.status).toBe(429);
      expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await ex("198.51.100.78")).status).toBe(401);
    }, 30_000);
  });

  // test_ask_conversation_detail.py / test_ask_continuation.py
  describe("conversation list and detail", () => {
    const conv = async (over: Partial<typeof askConversations.$inferInsert> = {}) => {
      const id = crypto.randomUUID();
      await ctx.db.insert(askConversations).values({ id, userId: owner.id, title: "t", turns: [], config: {}, ...over });
      return id;
    };

    it("a pinned conversation comes first, the rest newest first", async () => {
      const u = await addUser(ctx.db);
      const token = await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60);
      const mk = (title: string, updated: string, config: Record<string, unknown> = {}) =>
        ctx.db.insert(askConversations).values({ id: crypto.randomUUID(), userId: u.id, title, turns: [], config, updatedAt: updated });
      await mk("Pinned Old", "2026-09-01T00:00:00Z", { pinned: true });
      await mk("New Unpinned", "2026-10-01T00:00:00Z");
      await mk("Newer Unpinned", "2026-10-02T00:00:00Z");
      const list = (await (await ctx.app.request("/api/ask/conversations", { headers: { authorization: `Bearer ${token}` } })).json()) as { title: string }[];
      expect(list.map((c) => c.title)).toEqual(["Pinned Old", "Newer Unpinned", "New Unpinned"]);
      // SQL must order pinned rows first BEFORE applying LIMIT so old pinned chats are never dropped
      const top1 = (await (await ctx.app.request("/api/ask/conversations?limit=1&offset=0", { headers: { authorization: `Bearer ${token}` } })).json()) as { title: string }[];
      expect(top1.map((c) => c.title)).toEqual(["Pinned Old"]);
      const page = (await (await ctx.app.request("/api/ask/conversations?limit=1&offset=1", { headers: { authorization: `Bearer ${token}` } })).json()) as { title: string }[];
      expect(page.map((c) => c.title)).toEqual(["Newer Unpinned"]);
    });

    it("pin-only PATCH busts list cache immediately, preserves updated_at, and updates detail ETag", async () => {
      const u = await addUser(ctx.db);
      const token = await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60);
      const h = { authorization: `Bearer ${token}` };
      const oldId = crypto.randomUUID();
      const newId = crypto.randomUUID();
      await ctx.db.insert(askConversations).values([
        { id: oldId, userId: u.id, title: "Old Chat", turns: [], config: {}, updatedAt: "2026-09-01T00:00:00Z" },
        { id: newId, userId: u.id, title: "New Chat", turns: [], config: {}, updatedAt: "2026-10-02T00:00:00Z" },
      ]);

      // Warm list cache and capture detail ETag before pinning
      const beforeList = (await (await ctx.app.request("/api/ask/conversations", { headers: h })).json()) as { id: string; updated_at: string; config?: { pinned?: boolean } }[];
      expect(beforeList.map((c) => c.id)).toEqual([newId, oldId]);
      const oldUpdatedBefore = beforeList.find((c) => c.id === oldId)!.updated_at;
      const detBefore = await ctx.app.request(`/api/ask/conversations/${oldId}`, { headers: h });
      const etagBefore = detBefore.headers.get("etag");
      expect(etagBefore).toBeTruthy();

      // Pin the older conversation
      const pinRes = await ctx.app.request(`/api/ask/conversations/${oldId}`, {
        method: "PATCH",
        headers: { ...h, "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      });
      expect(pinRes.status).toBe(200);

      // Immediate list read reflects pinned order without stale cache, and keeps original updated_at
      const afterList = (await (await ctx.app.request("/api/ask/conversations", { headers: h })).json()) as { id: string; updated_at: string; config?: { pinned?: boolean } }[];
      expect(afterList.map((c) => c.id)).toEqual([oldId, newId]);
      expect(afterList[0]!.config?.pinned).toBe(true);
      expect(afterList[0]!.updated_at).toBe(oldUpdatedBefore);

      // Detail ETag changes on pin toggle so clients do not receive a stale 304
      const detAfter = await ctx.app.request(`/api/ask/conversations/${oldId}`, {
        headers: { ...h, "if-none-match": etagBefore! },
      });
      expect(detAfter.status).toBe(200);
      expect(detAfter.headers.get("etag")).not.toBe(etagBefore);
    });

    it("someone else's conversation isn't listed or opened", async () => {
      const other = await addUser(ctx.db);
      const id = await conv({ userId: other.id, title: "theirs" });
      const list = (await (await get("/api/ask/conversations")).json()) as { id: string }[];
      expect(list.some((c) => c.id === id)).toBe(false);
      expect((await get(`/api/ask/conversations/${id}`)).status).toBe(404);
    });

    it("a conversation that isn't there, and no document either, is a 404", async () => {
      const res = await get(`/api/ask/conversations/${crypto.randomUUID()}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).toContain("Conversation not found");
    });

    it("an empty conversation answers with no turns; a long one in pages from the end, scrolling up reads the page before", async () => {
      const empty = await conv();
      const e = (await (await get(`/api/ask/conversations/${empty}?limit=40`)).json()) as { turns: unknown[]; total_turns: number };
      expect([e.turns.length, e.total_turns]).toEqual([0, 0]);

      const turns = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `第 ${i} 条` }));
      const long = await conv({ turns, messageCount: 100 });
      const last = (await (await get(`/api/ask/conversations/${long}?limit=40`)).json()) as { turns: { content: string }[]; total_turns: number; has_more: boolean; offset: number };
      expect([last.turns.length, last.total_turns, last.has_more, last.offset]).toEqual([40, 100, true, 60]);
      expect(last.turns[0]!.content).toBe("第 60 条");
      const before = (await (await get(`/api/ask/conversations/${long}?limit=40&before=60`)).json()) as { turns: { content: string }[]; offset: number; has_more: boolean };
      expect([before.turns[0]!.content, before.turns.at(-1)!.content, before.offset, before.has_more]).toEqual(["第 20 条", "第 59 条", 20, true]);
      const whole = (await (await get(`/api/ask/conversations/${long}`)).json()) as { turns: unknown[] };
      expect(whole.turns).toHaveLength(100);
    });

    it("renaming and pinning are saved; a deleted conversation is gone", async () => {
      const id = await conv({ title: "旧标题" });
      const patch = await ctx.app.request(`/api/ask/conversations/${id}`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ title: "新标题", pinned: true }) });
      expect(patch.status).toBe(200);
      const [row] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, id));
      expect(row!.title).toBe("新标题");
      expect((row!.config as { pinned?: boolean }).pinned).toBe(true);
      expect((await ctx.app.request(`/api/ask/conversations/${id}`, { method: "DELETE", headers: auth })).status).toBeLessThan(300);
      expect((await get(`/api/ask/conversations/${id}`)).status).toBe(404);
    });
  });

  // test_etag_middleware.py
  it("a GET answers with an ETag, and the same ETag back is a 304", async () => {
    const first = await get("/api/todos");
    const tag = first.headers.get("etag");
    expect(tag).toBeTruthy();
    expect((await get("/api/todos", { "if-none-match": tag! })).status).toBe(304);
  });
});
