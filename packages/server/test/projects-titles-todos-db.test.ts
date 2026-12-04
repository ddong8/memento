import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import {
  askConversations,
  conversationMessages,
  documents,
  machines,
  projects,
  todos,
  tools,
  userMemories,
} from "../src/db/pulled/schema";
import {
  extractCustomTitle,
  isJunkOrUuidTitle,
  isJunkProject,
} from "../src/services/ingest-service";
import {
  addExclusion,
  exclusionKey,
  matchAnyExclusion,
  matchesExclusion,
  memoryProject,
  purgeExclusion,
  restoreExclusion,
} from "../src/services/project-exclusion";
import { pickProjectPath, projectDevices } from "../src/services/project-placement";
import { cleanTitle, fingerprint, parseDue, todoCounts } from "../src/services/todos";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_project_exclusion.py, test_project_placement.py,
// test_title_healing.py, and test_todo_service.py.

describe("project exclusion, placement, title healing, and todo helpers (pure)", () => {
  it("exclusionKey, matchesExclusion (glob *), and memoryProject match consistently", () => {
    expect(exclusionKey("Test App")).toBe("testapp");
    const starKey = exclusionKey("secret-*");
    expect(matchesExclusion(starKey, "secret-client")).toBe(true);
    expect(matchesExclusion(starKey, "public-client")).toBe(false);
    expect(matchAnyExclusion(["foo", exclusionKey("bar-*")], "bar-123")).toBe(exclusionKey("bar-*"));
    expect(memoryProject("/project/test-app/overview", "proj_test-app_overview", "x", "project")).toBe("test-app");
    expect(memoryProject(null, "k", "【memento】规则", "pitfall")).toBe("memento");
  });

  it("isJunkProject rejects home roots, app data, and Antigravity scratch while keeping real projects", () => {
    expect(isJunkProject("transcript.jsonl", null)).toBe(true);
    expect(isJunkProject("Users", "/Users")).toBe(true);
    expect(isJunkProject("memento", "C:\\Users\\Admin\\AppData\\Local\\Memento")).toBe(true);
    expect(isJunkProject("scratch", "/Users/x/.gemini/antigravity/scratch")).toBe(true);
    expect(isJunkProject("todo-app", "/Users/x/.gemini/antigravity/scratch/todo-app")).toBe(false);
    expect(isJunkProject("scratch", "/Users/x/dev/scratch")).toBe(false);
    expect(isJunkProject("memento", "/Users/x/dev/memento")).toBe(false);
  });

  it("pickProjectPath prefers exact folder name over deeper subfolder and handles dash/underscore", () => {
    const p1 = pickProjectPath(
      [
        { machineId: "m1", path: "/dev/memento/apps/web", documents: 5, lastActive: 200, lastActiveRaw: null },
        { machineId: "m1", path: "/dev/memento", documents: 2, lastActive: 100, lastActiveRaw: null },
      ],
      "memento",
      "memento",
    );
    expect(p1).toBe("/dev/memento");

    const p2 = pickProjectPath([{ machineId: "m1", path: "/dev/my_cool_app", documents: 1, lastActive: 100, lastActiveRaw: null }], "my-cool-app", "my-cool-app");
    expect(p2).toBe("/dev/my_cool_app");
  });

  it("projectDevices assigns each device its own folder and folds merged records in", () => {
    const devs = projectDevices(
      "memento",
      "memento",
      [
        { machineId: "m1", path: "/Users/x/dev/memento", documents: 3, lastActive: 100, lastActiveRaw: null },
        { machineId: "m2", path: "C:/dev/memento", documents: 2, lastActive: 200, lastActiveRaw: null },
      ],
      [],
      new Map([
        ["m1", { deviceId: "tok-mac", name: "mac" }],
        ["m2", { deviceId: "tok-win", name: "win" }],
      ]),
    );
    expect(devs.map((d) => [d.name, d.source_path]).sort()).toEqual([
      ["mac", "/Users/x/dev/memento"],
      ["win", "C:/dev/memento"],
    ]);
  });

  it("extractCustomTitle & isJunkOrUuidTitle detect UUID/junk titles and parse escaped customTitle", () => {
    expect(extractCustomTitle('{"type":"custom-title","customTitle":"say \\"hi\\""}')).toBe('say "hi"');
    expect(extractCustomTitle('{"type":"user"}')).toBeNull();
    expect(isJunkOrUuidTitle("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isJunkOrUuidTitle("修复登录跳转问题")).toBe(false);
  });

  it("todo helpers clean titles, compute punctuation-insensitive fingerprints, and parse due dates", () => {
    expect(cleanTitle("  hello   world  ")).toBe("hello world");
    expect(cleanTitle(null)).toBe("");
    expect(cleanTitle("a".repeat(300))).toHaveLength(200);
    expect(fingerprint("Buy milk!")).toBe(fingerprint("buy milk"));
    const due = parseDue("2026-10-20");
    expect(due).toBeTruthy();
    expect(Number.isFinite(Date.parse(due!))).toBe(true);
    expect(parseDue("invalid")).toBeNull();
    expect(parseDue(null)).toBeNull();
  });
});

describe.skipIf(!TEST_DB)("project exclusion purge, placement routes, conversation patch, and todo counts (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let macId: string;
  let winId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "viewer" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    macId = crypto.randomUUID();
    winId = crypto.randomUUID();
    await ctx.db.insert(machines).values([
      { id: macId, name: "mac-mini (Darwin)", collectorTokenHash: "tok-proj-mac", userId: user.id, lastHeartbeat: new Date().toISOString() },
      { id: winId, name: "win-pc (Windows)", collectorTokenHash: "tok-proj-win", userId: user.id, lastHeartbeat: new Date().toISOString() },
    ]);
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("excluding a project removes its documents/memories/conversations and restoreExclusion reverses it", async () => {
    const pid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const memId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    await ctx.db.insert(projects).values({
      id: pid,
      toolId: "claude_code",
      slug: "private-alpha",
      title: "private-alpha",
      sourcePath: "/dev/private-alpha",
      visibility: "private",
    });
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      projectId: pid,
      machineId: macId,
      relativePath: "projects/-dev-private-alpha/s1.jsonl",
      category: "conversation",
      contentType: "jsonl",
      title: "secret talk",
      content: "top secret",
      contentHash: "h-excl",
      fileSizeBytes: 10,
      metadata: { cwd: "/dev/private-alpha" },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(userMemories).values({
      id: memId,
      userId: user.id,
      category: "fact",
      key: "alpha_fact",
      content: "【private-alpha】内部配置",
      confidence: 0.9,
      source: "dreaming",
      status: "active",
      isFolder: false,
      treePath: "/projects/private-alpha/alpha_fact",
    });
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "private-alpha chat",
      cwd: "/dev/private-alpha",
      config: { project_id: "private-alpha" },
      turns: [],
    });

    const entry = await addExclusion(ctx.db, user.id, "private-alpha");
    expect(entry.key).toBe("privatealpha");
    await purgeExclusion(ctx.db, null, user, entry.key);

    const [docAfter] = await ctx.db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    expect(docAfter).toBeUndefined();
    const [memAfter] = await ctx.db.select().from(userMemories).where(eq(userMemories.id, memId)).limit(1);
    expect(memAfter?.status).toBe("excluded");

    const restored = await restoreExclusion(ctx.db, null, user, "privatealpha");
    expect(restored).not.toBeNull();
    const [memRestored] = await ctx.db.select().from(userMemories).where(eq(userMemories.id, memId)).limit(1);
    expect(memRestored?.status).toBe("active");
  });

  it("PATCH /api/conversations/:id updates document title and rejects empty titles", async () => {
    const pid = crypto.randomUUID();
    const docId = crypto.randomUUID();
    await ctx.db.insert(projects).values({ id: pid, toolId: "claude_code", slug: "demo-app", title: "demo-app", sourcePath: "/dev/demo-app", visibility: "private" });
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      projectId: pid,
      machineId: macId,
      relativePath: "projects/demo-app/session-123.jsonl",
      category: "conversation",
      contentType: "jsonl",
      title: "Old Prompt Title",
      content: "hello",
      contentHash: "h-patch",
      fileSizeBytes: 5,
      metadata: { session_id: "session-123", cwd: "/dev/demo-app" },
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(conversationMessages).values([
      { documentId: docId, lineNumber: 1, role: "user", messageType: "user", content: "hi", metadata: {} },
      { documentId: docId, lineNumber: 2, role: "assistant", messageType: "assistant", content: "hello", metadata: {} },
    ]);

    const bad = await ctx.app.request(`/api/conversations/${docId}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "" }),
    });
    expect(bad.status).toBe(422);

    const ok = await ctx.app.request(`/api/conversations/${docId}`, {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "新会话标题" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: "ok", title: "新会话标题" });

    const [updated] = await ctx.db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    expect(updated?.title).toBe("新会话标题");
  });

  it("todoCounts computes open, overdue, done_recent, and added_recent in one query", async () => {
    const yesterday = new Date(Date.now() - 2 * 86400_000).toISOString();
    const tomorrow = new Date(Date.now() + 2 * 86400_000).toISOString();
    await ctx.db.insert(todos).values([
      { id: crypto.randomUUID(), userId: user.id, title: "overdue task", fingerprint: "fp1", status: "open", source: "manual", dueAt: yesterday },
      { id: crypto.randomUUID(), userId: user.id, title: "future task", fingerprint: "fp2", status: "open", source: "manual", dueAt: tomorrow },
      { id: crypto.randomUUID(), userId: user.id, title: "done task", fingerprint: "fp3", status: "done", source: "manual", closedAt: new Date().toISOString() },
    ]);

    const counts = await todoCounts(ctx.db, user.id);
    expect(counts.open).toBe(2);
    expect(counts.overdue).toBe(1);
    expect(counts.done_recent).toBe(1);
    expect(counts.added_recent).toBe(3);
  });
});
