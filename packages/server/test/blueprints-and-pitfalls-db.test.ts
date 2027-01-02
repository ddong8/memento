import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import {
  documents,
  machines,
  projects,
  sessionReviews,
  tools,
  userMemories,
  userProfiles,
} from "../src/db/pulled/schema";
import * as aiProvider from "../src/services/ai-provider";
import { isCodeBlueprintPath, pickFreshest } from "../src/services/blueprint-pick";
import { pickDevicePitfalls, pitfallLine, renderDeviceProfile } from "../src/services/profile-read";
import { INJECTION_TARGETS, profileTargets, targetsOff } from "../src/services/profile-targets";
import { devicePitfalls, isSlipMemory, pitfallsCleared, reviewSession, reviewStats } from "../src/services/retrospective-service";
import { buildUserBlueprint } from "../src/services/user-blueprint-service";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_blueprint_pick.py, test_code_blueprint_rename.py, test_user_blueprint.py,
// test_device_pitfalls.py, test_pitfall_slips.py, and test_profile_targets.py.

function makeBp(name: string, commit: string, day: string, history: Array<[string, string]>, heading = "# Code Blueprint"): string {
  const latest = history[0] ?? [commit, day];
  const evo = history.map(([h, d]) => `- \`${h}\` (${d}): change ${h}`).join("\n");
  return (
    `${heading}: ${name}\n\n` +
    "> [!NOTE]\n" +
    `> **Living Blueprint Auto-Generated** · Branch: \`main\` · Commit: \`${commit}\` · Updated: \`${day}\`\n\n` +
    "## 0. 速览与章节索引 (Quick Summary & Section Index)\n\n" +
    `- 类型 (Type): Monorepo\n- 最近改动 (Latest): \`${latest[0]}\` (${latest[1]}): change ${latest[0]}\n\n` +
    "## 1. Project Overview & Tech Stack\n- **Core Languages**: `TypeScript/JavaScript`\n\n" +
    `## 9. Recent Architectural Evolutions\n\n${evo}\n`
  );
}

const LAPTOP_BP = makeBp("memento", "3bc178f99", "2026-10-17", [["3bc178f99", "2026-10-17"], ["1a2b3c4d5", "2026-10-16"]], "# Project Blueprint");
const MINI_BP = makeBp("memento", "31ea7d9d", "2026-11-09", [["31ea7d9d", "2026-11-09"], ["42e2eb50", "2026-11-09"]]);
const WIN_BP = makeBp("memento", "33985afb", "2026-11-03", [["33985afb", "2026-11-03"]]);

describe("blueprint picking, code blueprint rename, pitfalls formatting, and profile targets (pure)", () => {
  it("pickFreshest prefers newest commit / descendant over last-synced copy", () => {
    const now = Date.UTC(2026, 10, 9, 2, 0);
    const rows = [
      { text: LAPTOP_BP, synced: new Date(now).toISOString() },
      { text: WIN_BP, synced: new Date(now - 3600_000).toISOString() },
      { text: MINI_BP, synced: new Date(now - 7200_000).toISOString() },
    ];
    expect(pickFreshest(rows, (r) => r.text, (r) => r.synced)?.text).toBe(MINI_BP);

    // Same day: descendant whose history contains the other's commit wins (even with 8 vs 9 hex digits)
    const ahead = makeBp("x", "bbbbbbbbb", "2026-11-09", [["bbbbbbbbb", "2026-11-09"], ["aaaaaaaaa", "2026-11-09"]]);
    const behind = makeBp("x", "aaaaaaaa", "2026-11-09", [["aaaaaaaa", "2026-11-09"]]);
    expect(
      pickFreshest(
        [
          { text: behind, synced: new Date(now).toISOString() },
          { text: ahead, synced: new Date(now - 10_800_000).toISOString() },
        ],
        (r) => r.text,
        (r) => r.synced,
      )?.text,
    ).toBe(ahead);

    expect(pickFreshest([{ text: "", synced: new Date(now).toISOString() }], (r) => r.text, (r) => r.synced)).toBeNull();
  });

  it("isCodeBlueprintPath matches whole CODE_BLUEPRINT.md and legacy PROJECT_BLUEPRINT.md only", () => {
    expect(isCodeBlueprintPath("memento/CODE_BLUEPRINT.md")).toBe(true);
    expect(isCodeBlueprintPath("CODE_BLUEPRINT.md")).toBe(true);
    expect(isCodeBlueprintPath("memento/PROJECT_BLUEPRINT.md")).toBe(true);
    expect(isCodeBlueprintPath("memento/MY_CODE_BLUEPRINT.md")).toBe(false);
    expect(isCodeBlueprintPath("memento/BUSINESS_BLUEPRINT.md")).toBe(false);
  });

  it("pitfallLine, pickDevicePitfalls, and renderDeviceProfile format machine pitfalls safely and strip secrets", () => {
    const line = pitfallLine("【memento】ruff 不在 PATH。现象：command not found；原因：未装在 venv；解决：改用 uv run --with ruff");
    expect(line).toContain("ruff 不在 PATH");
    expect(line).toContain("uv run --with ruff");

    // Secrets / internal IPs / block markers must be filtered out
    const secretPicked = pickDevicePitfalls([
      "【ops】连接失败。解决：访问 http://192.168.1.87:18002 并用 sk-1234567890abcdef1234567890",
      "【memento】ruff 不在 PATH。解决：改用 uv run --with ruff",
    ]);
    expect(secretPicked.some(([, txt]) => txt.includes("sk-123456"))).toBe(false);
    expect(secretPicked.some(([, txt]) => txt.includes("ruff"))).toBe(true);

    const rendered = renderDeviceProfile("## 通用规则\n- 用中文回复", "Mac", {}, [
      "【memento】ruff 不在 PATH。解决：改用 uv run --with ruff",
    ]);
    expect(rendered).toContain("### 这台设备上反复踩过的坑");
    expect(rendered).toContain("ruff");

    const renderedNoPitfalls = renderDeviceProfile("## 通用规则\n- 用中文回复", "Mac", {}, []);
    expect(renderedNoPitfalls).not.toContain("### 这台设备上反复踩过的坑");
  });

  it("isSlipMemory distinguishes AI editing slips from genuine environment pitfalls", () => {
    expect(isSlipMemory("edit_file 替换参数写错导致匹配失败，未先 read_file 确认行号")).toBe(true);
    expect(isSlipMemory("【memento】ruff 不在 PATH，需用 uv run --with ruff 临时拉起")).toBe(false);
  });

  it("profileTargets injects into all tools by default and respects turned-off list", () => {
    expect(profileTargets({ profileTargetsOff: null })).toEqual([...INJECTION_TARGETS]);
    expect(profileTargets({ profileTargetsOff: ["workbuddy", "hermes"] })).toEqual([
      "claude_code",
      "codex",
      "antigravity",
      "openclaw",
      "alma",
    ]);
    expect(targetsOff(["claude_code", "codex", "antigravity", "openclaw", "alma"])).toEqual(["workbuddy", "hermes"]);
  });

  it("pitfallsCleared maps the cleared ids to the rows in force, once each", () => {
    const inForce = new Map<string, [string, string]>([
      ["merged", ["kept", "c"]],
      ["kept", ["kept", "c"]],
      ["solo", ["solo", "c"]],
    ]);
    expect(pitfallsCleared({ pitfalls_cleared: ["merged", "kept", "gone", "solo"] }, inForce)).toEqual(["kept", "solo"]);
    expect(pitfallsCleared({ pitfalls_seen: ["solo"] }, inForce)).toEqual([]);
    expect(pitfallsCleared(null, inForce)).toEqual([]);
  });
});

describe.skipIf(!TEST_DB)("blueprints, device pitfalls, slips, and profile targets (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let macId: string;
  let laptopId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "viewer" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    macId = crypto.randomUUID();
    laptopId = crypto.randomUUID();
    await ctx.db.insert(machines).values([
      { id: macId, name: "mac-mini (Darwin)", collectorTokenHash: "tok-bp-mini", userId: user.id, lastHeartbeat: new Date().toISOString() },
      { id: laptopId, name: "laptop (Darwin)", collectorTokenHash: "tok-bp-laptop", userId: user.id, lastHeartbeat: new Date().toISOString() },
    ]);
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GET /api/projects/:id/blueprint picks newest code commit over last-synced checkout", async () => {
    const pid = crypto.randomUUID();
    await ctx.db.insert(projects).values({ id: pid, toolId: "claude_code", slug: "memento", title: "memento", sourcePath: "/dev/memento", visibility: "private" });
    const now = Date.now();
    await ctx.db.insert(documents).values([
      {
        id: crypto.randomUUID(),
        toolId: "claude_code",
        projectId: pid,
        machineId: laptopId,
        relativePath: "memento/PROJECT_BLUEPRINT.md",
        category: "identity",
        contentType: "markdown",
        content: LAPTOP_BP,
        contentHash: "h-lap",
        fileSizeBytes: LAPTOP_BP.length,
        metadata: {},
        visibility: "private",
        needsReview: false,
        embeddingStatus: "done",
        embeddingAttempts: 0,
        knowledgeStatus: "done",
        knowledgeAttempts: 0,
        syncedAt: new Date(now).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        toolId: "claude_code",
        projectId: pid,
        machineId: macId,
        relativePath: "memento/CODE_BLUEPRINT.md",
        category: "identity",
        contentType: "markdown",
        content: MINI_BP,
        contentHash: "h-mini",
        fileSizeBytes: MINI_BP.length,
        metadata: {},
        visibility: "private",
        needsReview: false,
        embeddingStatus: "done",
        embeddingAttempts: 0,
        knowledgeStatus: "done",
        knowledgeAttempts: 0,
        syncedAt: new Date(now - 7200_000).toISOString(),
      },
    ]);

    const res = await ctx.app.request(`/api/projects/${pid}/blueprint`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { codebase_blueprint: string | null };
    expect(body.codebase_blueprint).toBe(MINI_BP);
  });

  it("buildUserBlueprint isolates by user's own devices and includes CODE_BLUEPRINT.md + BUSINESS_BLUEPRINT.md", async () => {
    const otherUser = await addUser(ctx.db, { role: "viewer" });
    const otherMacId = crypto.randomUUID();
    const otherProjId = crypto.randomUUID();
    await ctx.db.insert(machines).values({
      id: otherMacId,
      name: "other-box (Linux)",
      collectorTokenHash: "tok-other-bp",
      userId: otherUser.id,
      lastHeartbeat: new Date().toISOString(),
    });
    await ctx.db.insert(projects).values({ id: otherProjId, toolId: "claude_code", slug: "secret-other", title: "secret-other", sourcePath: "/dev/secret-other", visibility: "private" });
    await ctx.db.insert(documents).values({
      id: crypto.randomUUID(),
      toolId: "claude_code",
      projectId: otherProjId,
      machineId: otherMacId,
      relativePath: "secret-other/CODE_BLUEPRINT.md",
      category: "identity",
      contentType: "markdown",
      content: makeBp("secret-other", "deadbeef", "2026-11-10", [["deadbeef", "2026-11-10"]]),
      contentHash: "h-sec",
      fileSizeBytes: 100,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });

    const bp = await buildUserBlueprint(ctx.db, null, user, true);
    const md = String(bp.markdown ?? bp.content ?? "");
    expect(md).toContain("memento");
    expect(md).not.toContain("secret-other");
  });

  it("PUT /api/profile/devices/:id/targets turns off just one tool and PUT /api/profile/pitfalls/settings toggles device pitfalls", async () => {
    await ctx.db.insert(userProfiles).values({
      id: crypto.randomUUID(),
      userId: user.id,
      status: "published",
      version: 1,
      content: "## 通用规则\n- 始终用中文回复",
      stats: {},
      publishedAt: new Date().toISOString(),
    });

    const targetsRes = await ctx.app.request("/api/profile/devices/tok-bp-mini/targets", {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ targets: INJECTION_TARGETS.filter((t) => t !== "codex") }),
    });
    expect(targetsRes.status).toBe(200);
    const targetsBody = (await targetsRes.json()) as { targets: string[] };
    expect(targetsBody.targets).not.toContain("codex");
    expect(targetsBody.targets).toContain("claude_code");

    const [macRow] = await ctx.db.select().from(machines).where(eq(machines.id, macId)).limit(1);
    expect(macRow?.profileTargetsOff).toEqual(["codex"]);

    // Toggle profile_pitfalls off and verify it persists without erasing other settings
    const toggleRes = await ctx.app.request("/api/profile/pitfalls/settings", {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    expect(await toggleRes.json()).toEqual({ enabled: false });
  });

  it("devicePitfalls returns only active pitfalls hit again on that device, and reviewSession drops AI slips", async () => {
    const activePitId = crypto.randomUUID();
    const dormantPitId = crypto.randomUUID();
    await ctx.db.insert(userMemories).values([
      {
        id: activePitId,
        userId: user.id,
        category: "pitfall",
        key: "pitfall_ruff",
        content: "【memento】ruff 不在 PATH，需用 uv run --with ruff 临时拉起",
        confidence: 0.9,
        source: "dreaming",
        status: "active",
        isFolder: false,
      },
      {
        id: dormantPitId,
        userId: user.id,
        category: "pitfall",
        key: "pitfall_old",
        content: "【memento】旧环境已修复的坑，需重启服务",
        confidence: 0.9,
        source: "dreaming",
        status: "dormant",
        isFolder: false,
      },
    ]);
    const docId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      machineId: macId,
      relativePath: "sessions/pit-hit.jsonl",
      category: "conversation",
      contentType: "jsonl",
      content: "ruff failed",
      contentHash: "h-pit",
      fileSizeBytes: 11,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(sessionReviews).values({
      userId: user.id,
      documentId: docId,
      summary: "repeat hit",
      outcome: "success",
      messageCount: 5,
      result: { pitfalls_seen: [activePitId, dormantPitId] },
    });

    const pitMap = await devicePitfalls(ctx.db, null, user);
    const macHits = pitMap[macId] ?? [];
    expect(macHits.some((p) => p.content.includes("ruff"))).toBe(true);
    expect(macHits.some((p) => p.content.includes("旧环境已修复"))).toBe(false);

    // reviewSession drops both kind="slip" and slip-shaped kind="env", while saving genuine env pitfalls
    vi.spyOn(aiProvider, "callPlainChat").mockResolvedValue(
      JSON.stringify({
        summary: "review",
        outcome: "done",
        pitfalls: [
          {
            kind: "slip",
            title: "一次性脚本语法错",
            symptom: "SyntaxError",
            cause: "AI 临时脚本写错",
            fix: "改语法",
          },
          {
            kind: "env",
            title: "猜错表名",
            symptom: "relation does not exist",
            cause: "猜测的表名不对",
            fix: "先查 schema",
          },
          {
            kind: "env",
            title: "uv sync 要先装 Python 3.12",
            symptom: "No interpreter found",
            cause: "系统未装 3.12",
            fix: "uv python install 3.12",
          },
        ],
        rules: [],
      }),
    );
    const doc2Id = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: doc2Id,
      toolId: "claude_code",
      machineId: macId,
      relativePath: "sessions/slip.jsonl",
      category: "conversation",
      contentType: "jsonl",
      content: "User: fix it\nAssistant: done\n" + "x".repeat(400),
      contentHash: "h-slip",
      fileSizeBytes: 500,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    const rev = await reviewSession(ctx.db, ctx.settings, null, user, {
      docId: doc2Id,
      toolId: "claude_code",
      project: "memento",
      projectSlug: "memento",
      title: "slip session",
      messages: 10,
      toolCalls: 0,
      prevMessages: 0,
      lastAtIso: new Date().toISOString(),
    });
    expect(rev.slips).toBe(2);
    expect(rev.pitfalls_new).toBe(1);
    const allMems = await ctx.db.select().from(userMemories).where(eq(userMemories.userId, user.id));
    expect(allMems.some((m) => m.content.includes("一次性脚本语法错"))).toBe(false);
    expect(allMems.some((m) => m.content.includes("猜错表名"))).toBe(false);
    expect(allMems.some((m) => m.content.includes("uv sync 要先装 Python 3.12"))).toBe(true);

    // reviewStats counts only active non-slip pitfalls hit again
    const stats = await reviewStats(ctx.db, user);
    expect(stats.pitfall_repeats).toBe(1);
  });

  it("a device pitfall a later session on that device showed no longer holds drops out until hit again", async () => {
    const u = await addUser(ctx.db);
    const devId = crypto.randomUUID();
    await ctx.db.insert(machines).values({ id: devId, name: "win", collectorTokenHash: `tok-clear-${devId.slice(0, 6)}`, userId: u.id });
    const pitId = crypto.randomUUID();
    const other = crypto.randomUUID();
    await ctx.db.insert(userMemories).values([
      { id: other, userId: u.id, category: "pitfall", key: "pitfall_other", content: "【x】另一个坑：bash 不是内部或外部命令", confidence: 0.9, source: "dreaming", status: "active", isFolder: false },
      { id: pitId, userId: u.id, category: "pitfall", key: "pitfall_py", content: "【memento】python 不是内部或外部命令", confidence: 0.9, source: "dreaming", status: "active", isFolder: false },
    ]);
    const session = async (result: Record<string, unknown>, daysAgo: number) => {
      const docId = crypto.randomUUID();
      await ctx.db.insert(documents).values({ id: docId, machineId: devId, toolId: "claude_code", category: "conversation", contentType: "jsonl", relativePath: `clear-${docId}.jsonl`, contentHash: `hc-${docId}`, fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 });
      await ctx.db.insert(sessionReviews).values({ documentId: docId, userId: u.id, messageCount: 10, outcome: "done", result, reviewedAt: new Date(Date.now() - daysAgo * 86400_000).toISOString() });
      return docId;
    };
    // devicePitfalls is cached (an in-process L1 even without Redis): read it fresh after each change
    const onDevice = async () => {
      l1ClearForTests();
      return (await devicePitfalls(ctx.db, null, u))[devId];
    };
    await session({ pitfalls_seen: [pitId] }, 5);
    await session({ pitfalls_seen: [pitId] }, 4);
    expect((await onDevice())!.map((p) => [p.id, p.hits])).toEqual([[pitId, 2]]);

    // The reviewer sees this device's pitfall first and says the session showed it no longer holds
    const docId = await session({}, 3);
    const chat = vi.spyOn(aiProvider, "callPlainChat").mockResolvedValue(
      JSON.stringify({ outcome: "done", summary: "ran python fine", pitfalls: [], pitfalls_cleared: [{ p: "p1", evidence: "python -V 成功" }] }),
    );
    const rev = await reviewSession(ctx.db, ctx.settings, null, u, {
      docId,
      toolId: "claude_code",
      project: "memento",
      projectSlug: "memento",
      machineId: devId,
      title: "python works",
      messages: 10,
      toolCalls: 3,
      prevMessages: 0,
      lastAtIso: new Date().toISOString(),
    });
    const prompt = String((chat.mock.calls[0]![2] as { content: string }[])[1]!.content);
    expect(prompt).toContain("p1 【memento】python 不是内部或外部命令");
    expect(rev.pitfalls_cleared).toEqual([pitId]);
    await ctx.db
      .update(sessionReviews)
      .set({ reviewedAt: new Date(Date.now() - 3 * 86400_000).toISOString() })
      .where(eq(sessionReviews.documentId, docId));
    expect(await onDevice()).toBeUndefined();

    // Hit again after that: back, counting only the hits since it was cleared
    await session({ pitfalls_seen: [pitId] }, 1);
    expect((await onDevice())!.map((p) => [p.id, p.hits])).toEqual([[pitId, 1]]);
  });
});
