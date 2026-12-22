import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { deviceTasks, documents, machines, projects, tools, userProfiles } from "../src/db/pulled/schema";
import * as biz from "../src/services/business-blueprint";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_business_blueprint.py (the async half, against a real database): which uploaded file
// is a project's business blueprint (exactly BUSINESS_BLUEPRINT.md; the copy from the code blueprint's checkout
// first), the project's rules from its own profile section, sending an agent to the checkout the code blueprint came
// from, and the weekly automatic generation only for a project with rules on an online device (2026-12-04).
describe.skipIf(!TEST_DB)("business blueprints (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let deps: never;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  afterEach(() => vi.restoreAllMocks());

  const setup = async (title = "memento", profile: string | null = null) => {
    const u = await addUser(ctx.db, { role: "owner" });
    const mk = async (name: string) => (await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name, collectorTokenHash: `memento-${name}-${crypto.randomUUID().slice(0, 6)}`, userId: u.id }).returning())[0]!;
    const [mac, win] = [await mk("mac"), await mk("win")];
    const [p] = await ctx.db.insert(projects).values({ id: crypto.randomUUID(), slug: `${title}-${crypto.randomUUID().slice(0, 6)}`, title, visibility: "private" }).returning();
    if (profile) await ctx.db.insert(userProfiles).values({ id: crypto.randomUUID(), userId: u.id, status: "published", version: 1, content: profile, stats: {} });
    return { u, mac, win, p: p!, mids: [mac.id, win.id] };
  };
  const file = (machineId: string, projectId: string, rel: string, content: string, minutesAgo = 0, metadata: Record<string, unknown> = {}) =>
    ctx.db.insert(documents).values({
      id: crypto.randomUUID(), toolId: "claude_code", machineId, projectId, relativePath: rel, category: "document", contentType: "markdown", content, contentHash: "h", fileSizeBytes: 1, metadata,
      visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0, syncedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    });
  const PROFILE = "### 沟通\n- 用中文\n\n## 项目：memento\n- 会话标题所有设备一致\n- 名称不带 desktop 后缀\n\n## 项目：pubchem\n- 逆合成用英文\n";

  it("only a file named exactly BUSINESS_BLUEPRINT.md counts; the copy from the preferred checkout wins, else the newest", async () => {
    const s = await setup();
    await file(s.mac.id, s.p.id, "memory/project_business_blueprint.md", "an agent's memory note");
    expect(await biz.resolveBusinessBlueprint(ctx.db, s.p, s.mids)).toBeNull();
    await file(s.mac.id, s.p.id, "memento/BUSINESS_BLUEPRINT.md", "mac copy", 10);
    await file(s.win.id, s.p.id, "memento/BUSINESS_BLUEPRINT.md", "windows copy", 1);
    expect(await biz.resolveBusinessBlueprint(ctx.db, s.p, s.mids, s.mac.id)).toEqual(["mac copy", s.mac.id]);
    expect(await biz.resolveBusinessBlueprint(ctx.db, s.p, s.mids)).toEqual(["windows copy", s.win.id]);
  });

  it("the project's rules come from its own section of the profile", async () => {
    const s = await setup("memento", PROFILE);
    expect(await biz.projectRules(ctx.db, null, s.u, s.p)).toEqual(["- 会话标题所有设备一致", "- 名称不带 desktop 后缀"]);
  });

  it("generating sends an agent to the checkout the code blueprint came from; without one it says why (409)", async () => {
    // Its own name: an owner sees every device's files, and the first test left a memento blueprint around
    const s = await setup("gentest", "## 项目：gentest\n- 会话标题所有设备一致\n- 名称不带 desktop 后缀\n");
    const auth = { authorization: `Bearer ${await createAccessToken(s.u.id, s.u.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
    const generate = () => ctx.app.request(`/api/projects/${s.p.id}/business-blueprint/generate`, { method: "POST", headers: auth, body: JSON.stringify({ binary: "codex" }) });
    expect((await generate()).status).toBe(409);

    await file(s.mac.id, s.p.id, "gentest/CODE_BLUEPRINT.md", "# Code Blueprint: gentest", 0, { project_path: "/Users/me/dev/memento" });
    const res = await generate();
    expect(res.status).toBe(200);
    const out = (await res.json()) as { device: string; rules: number; cwd: string };
    expect([out.device, out.rules, out.cwd]).toEqual(["mac", 2, "/Users/me/dev/memento"]);
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, s.u.id));
    expect([task!.deviceId, task!.action]).toEqual([s.mac.collectorTokenHash, "agent"]);
    const pl = task!.payload as Record<string, string>;
    expect([pl.binary, pl.cwd]).toEqual(["codex", "/Users/me/dev/memento"]);
    expect(pl.prompt).toContain("会话标题所有设备一致");
    expect(pl.prompt).toContain("新建 BUSINESS_BLUEPRINT.md");
  });

  it("automatic generation: a project with rules and none yet, on an online device; offline or switched off sends nothing", async () => {
    const s = await setup("pubchem", PROFILE);
    await file(s.mac.id, s.p.id, "pubchem/CODE_BLUEPRINT.md", "# Code Blueprint: pubchem", 0, { project_path: "/Users/me/pubchem" });
    vi.spyOn(wsManager, "isOnline").mockReturnValue(false);
    expect(await biz.autoGenerateBusinessBlueprints(deps, s.u)).toEqual([]);
    expect(await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, s.u.id))).toHaveLength(0);

    vi.spyOn(wsManager, "isOnline").mockImplementation((d) => d === s.mac.collectorTokenHash);
    expect(await biz.autoGenerateBusinessBlueprints(deps, { ...s.u, proactiveSettings: { blueprint_auto: false } })).toEqual([]);
    expect(await biz.autoGenerateBusinessBlueprints(deps, s.u)).toEqual(["pubchem"]);
    const [task] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, s.u.id));
    expect((task!.payload as Record<string, string>).prompt).toContain("逆合成用英文");
  });

  it("which projects need one", () => {
    expect(biz.needsGeneration(null, [])).toBe(false);
    expect(biz.needsGeneration(null, ["- 逆合成实验条件统一使用英文"])).toBe(true);
  });
});
