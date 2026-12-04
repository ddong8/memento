import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { documents, machines, projects, tools, userMemories, userProfiles } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_profile_service.py (the async half, against a real database): the nightly profile
// draft — made from the user's rule memories, never over a draft the user is editing, not when it would say what the
// published one says, and telling a model failure apart from "nothing changed"; and which folder is a device's copy
// of a project (not a tool's file in it, not an installed app's folder) (2026-12-04).
const llm = vi.hoisted(() => ({ answer: "### 铁律\n- 部署只走 GitOps" as string | null, providers: true }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async () => llm.answer),
  getAiProviders: () => (llm.providers ? [{ name: "t", baseUrl: "http://x", apiKey: "k", model: "m", timeout: 1 }] : []),
}));
const { buildProfileDraft } = await import("../src/services/profile-draft");
const { deviceProjects } = await import("../src/services/project-placement");

describe.skipIf(!TEST_DB)("the profile draft (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    llm.answer = "### 铁律\n- 部署只走 GitOps";
    llm.providers = true;
  });

  const userWithRule = async () => {
    const u = await addUser(ctx.db);
    await ctx.db.insert(userMemories).values({ id: crypto.randomUUID(), userId: u.id, category: "rule", key: "gitops", content: "部署只走 GitOps", confidence: 1, source: "manual", isFolder: false });
    return u;
  };
  const profiles = async (userId: string) => ctx.db.select().from(userProfiles).where(eq(userProfiles.userId, userId));

  it("makes a draft from the user's rule memories", async () => {
    const u = await userWithRule();
    const [draft, status] = await buildProfileDraft(ctx.db, ctx.settings, null, u);
    expect(status).toBe("updated");
    expect(draft!.status).toBe("draft");
    expect(draft!.content).toContain("GitOps");
    expect(await profiles(u.id)).toHaveLength(1);
  });

  it("never overwrites a draft the user edited", async () => {
    const u = await userWithRule();
    await ctx.db.insert(userProfiles).values({ id: crypto.randomUUID(), userId: u.id, status: "draft", content: "我改过的", stats: { edited_by_user: true } });
    expect(await buildProfileDraft(ctx.db, ctx.settings, null, u)).toEqual([null, "user_editing"]);
    expect((await profiles(u.id))[0]!.content).toBe("我改过的");
  });

  it("no draft when it would say what the published profile says", async () => {
    const u = await userWithRule();
    await ctx.db.insert(userProfiles).values({ id: crypto.randomUUID(), userId: u.id, status: "published", version: 2, content: "### 铁律\n- 部署只走 GitOps", stats: {} });
    expect(await buildProfileDraft(ctx.db, ctx.settings, null, u)).toEqual([null, "same_as_published"]);
    expect(await profiles(u.id)).toHaveLength(1);
  });

  it("no input, no model, and a model failure are each told apart", async () => {
    const bare = await addUser(ctx.db);
    expect(await buildProfileDraft(ctx.db, ctx.settings, null, bare)).toEqual([null, "no_input"]);
    const u = await userWithRule();
    llm.answer = null;
    expect(await buildProfileDraft(ctx.db, ctx.settings, null, u)).toEqual([null, "llm_failed"]);
    llm.providers = false;
    expect(await buildProfileDraft(ctx.db, ctx.settings, null, u)).toEqual([null, "no_llm"]);
  });
});

describe.skipIf(!TEST_DB)("a device's folder for each project (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  /** [project title, project_path, how many documents, day of the month last synced] */
  const run = async (rows: [string, string, number, number][]) => {
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: `t-${crypto.randomUUID().slice(0, 8)}`, userId: u.id }).returning();
    const ids = new Map<string, string>();
    const now = Date.now();
    for (const [title, path, n, day] of rows) {
      if (!ids.has(title)) {
        const [p] = await ctx.db.insert(projects).values({ id: crypto.randomUUID(), slug: `${title}-${crypto.randomUUID().slice(0, 6)}`, title, visibility: "private" }).returning();
        ids.set(title, p!.id);
      }
      for (let i = 0; i < n; i++) {
        await ctx.db.insert(documents).values({
          id: crypto.randomUUID(), toolId: "claude_code", relativePath: `p/${crypto.randomUUID()}.jsonl`, category: "conversation", contentType: "jsonl", contentHash: "h", fileSizeBytes: 1,
          metadata: { project_path: path }, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0,
          machineId: m!.id, projectId: ids.get(title)!, syncedAt: new Date(now - (30 - day) * 86400_000).toISOString(),
        });
      }
    }
    return deviceProjects(ctx.db, null, m!);
  };

  it("a project's folder is its folder, not a tool's file inside another one", async () => {
    expect(await run([["memento", "/Users/h/dev/memento", 12, 20], ["memento", "/Users/h/.gemini/antigravity/brain/eebfe902/walkthrough.md", 1, 26]])).toEqual({ memento: "/Users/h/dev/memento" });
  });

  it("an installed app's folder is not the project", async () => {
    expect(await run([["memento", "d:/dev/2026/0914/memento", 2, 10], ["memento", "C:/Users/Admin/AppData/Local/Memento", 2, 26], ["memento", "C:\\Users\\Admin\\AppData\\Local\\Memento", 1, 25]])).toEqual({ memento: "d:/dev/2026/0914/memento" });
  });

  it("Claude Code's spelling of a folder (underscore for dash) still matches", async () => {
    expect(await run([["favorite-chat", "d:\\dev\\2026\\0123\\favorite_chat", 3, 26]])).toEqual({ "favorite-chat": "d:/dev/2026/0123/favorite_chat" });
  });
});
