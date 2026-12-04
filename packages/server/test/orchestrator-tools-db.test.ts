import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { documents, machines, projects, todos, tools, userMemories } from "../src/db/pulled/schema";
import { executeKnowledgeTool } from "../src/services/orchestrator-tools";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_orchestrator_tools.py (the TS tool set renamed some of them): core memory filtered
// by category, projects listed with their document counts, a todo closed by its id or title, and fetch_url never
// reaching the server's own network (2026-12-04).
describe.skipIf(!TEST_DB)("the AI orchestrator's knowledge tools (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let deps: never;
  let server: Server;
  let local = "";
  beforeAll(async () => {
    ctx = await setupApp();
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    server = createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end("<h1>internal admin</h1>"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await ctx?.sql.end();
  });
  const run = (u: Awaited<ReturnType<typeof addUser>>, name: string, args: Record<string, unknown>) => executeKnowledgeTool(deps, u, name, args);

  it("core memory filtered by category", async () => {
    const u = await addUser(ctx.db);
    await ctx.db.insert(userMemories).values([
      { id: crypto.randomUUID(), userId: u.id, category: "rule", key: "cn_reply", content: "始终用中文回复", confidence: 1, source: "manual", isFolder: false },
      { id: crypto.randomUUID(), userId: u.id, category: "preference", key: "font", content: "界面用系统字体", confidence: 1, source: "manual", isFolder: false },
    ]);
    const out = (await run(u, "get_core_memory", { category: "rule" })).output;
    expect(out).toContain("始终用中文回复");
    expect(out).not.toContain("界面用系统字体");
  });

  it("projects are listed with their document counts on the user's devices", async () => {
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: `t-${crypto.randomUUID().slice(0, 6)}`, userId: u.id }).returning();
    const title = `memento-${crypto.randomUUID().slice(0, 4)}`;
    const [p] = await ctx.db.insert(projects).values({ id: crypto.randomUUID(), slug: title, title, toolId: "claude_code", visibility: "private" }).returning();
    for (let i = 0; i < 3; i++) {
      await ctx.db.insert(documents).values({ id: crypto.randomUUID(), toolId: "claude_code", machineId: m!.id, projectId: p!.id, relativePath: `p/${crypto.randomUUID()}.jsonl`, category: "conversation", contentType: "jsonl", contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 });
    }
    const list = JSON.parse((await run(u, "list_projects", { query: title })).output) as { title: string; docs: number }[];
    expect(list).toEqual([expect.objectContaining({ title, docs: 3 })]);
  });

  it("a todo is closed by its id or by its title", async () => {
    const u = await addUser(ctx.db);
    const created = (await run(u, "create_todo", { title: "补齐单测" })).output;
    expect(created).toContain("补齐单测");
    const [t] = await ctx.db.select().from(todos).where(eq(todos.userId, u.id));
    expect((await run(u, "complete_todo", { todo_id: t!.id })).output).toContain("已完成待办：补齐单测");
    expect((await ctx.db.select().from(todos).where(eq(todos.id, t!.id)))[0]!.status).toBe("done");
    await run(u, "create_todo", { title: "发版后核对 pod 状态" });
    expect((await run(u, "complete_todo", { todo_id: "核对 pod" })).output).toContain("已完成待办");
    expect((await run(u, "complete_todo", { todo_id: "不存在的事" })).output).toContain("未找到待办");
  });

  it("fetch_url never reaches the server's own network", async () => {
    const u = await addUser(ctx.db);
    for (const url of [local, "http://localhost:80/", "http://[::ffff:127.0.0.1]/", "http://10.43.0.1/", "file:///etc/passwd", "http://metadata.internal/"]) {
      const out = (await run(u, "fetch_url", { url })).output;
      expect(out, url).toMatch(/安全拦截|域名解析失败/);
      expect(out, url).not.toContain("internal admin");
    }
  });
});
