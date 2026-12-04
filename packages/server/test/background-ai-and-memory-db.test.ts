import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import {
  conversationMessages,
  dailySummaries,
  documents,
  knowledgeEntities,
  knowledgeObservations,
  machines,
  tools,
  userMemories,
} from "../src/db/pulled/schema";
import * as aiProvider from "../src/services/ai-provider";
import { getAiProviders } from "../src/services/ai-provider";
import { generateDailySummaryFromDigests } from "../src/services/ai-summary";
import { cluster } from "../src/services/cluster";
import { readableMemory } from "../src/services/dreaming-core";
import { getBackfillStatus, setBackfillStatus } from "../src/services/dreaming-service";
import { extractedRecently, extractKnowledgeFromDocument } from "../src/services/graph-service";
import {
  countPrompts,
  regression,
  ruleMetrics,
  weekStartDate,
} from "../src/services/learning-eval-service";
import {
  classifyApp,
  getRecentRhythms,
  recordDailyRhythm,
  syncRhythmsFromCollector,
} from "../src/services/life";
import { sweepDormant } from "../src/services/memory-lifecycle";
import { runDailyDigest } from "../src/services/scheduler";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_daily_digest_rebake.py, test_llm_user_scope.py, test_graph_extraction.py,
// test_memory_sweep.py, test_memory_tree.py, test_readable_memory.py, test_learning_eval.py,
// test_life_rhythm.py, and test_dreaming_backfill.py.

const OWN_LLM = {
  custom_enabled: true,
  base_url: "https://llm.example/v1",
  model: "m",
  api_key: "k",
  background_model: "bg",
};

describe("user LLM scope, readable memory, learning eval math, and life rhythm helpers (pure)", () => {
  it("getAiProviders uses user's enabled model (with background_model priority) when system AI is empty", () => {
    const settings = { aiAllowPrivateEndpoints: true } as unknown as Parameters<typeof getAiProviders>[0];
    const emptyEnv: Record<string, string | undefined> = {
      MEMENTO_AI_API_KEY: "",
      MEMENTO_AI_FALLBACK_API_KEY: "",
      MEMENTO_AI_PROVIDERS: "",
    };
    expect(getAiProviders(settings, {}, emptyEnv)).toEqual([]);
    expect(getAiProviders(settings, { user: { llmSettings: OWN_LLM } }, emptyEnv).map((p) => p.name)).toEqual(["user_custom"]);
    expect(getAiProviders(settings, { background: true, user: { llmSettings: OWN_LLM } }, emptyEnv).map((p) => p.model)).toEqual([
      "bg",
      "m",
    ]);
    expect(getAiProviders(settings, { user: { llmSettings: { ...OWN_LLM, custom_enabled: false } } }, emptyEnv)).toEqual([]);
    expect(
      getAiProviders(settings, { user: { llmSettings: OWN_LLM }, customSettings: { ...OWN_LLM, model: "override" } }, emptyEnv)[0]?.model,
    ).toBe("override");
  });

  it("readableMemory formats JSON scenario memories into natural text and leaves plain memories alone", () => {
    const scenario = JSON.stringify({
      name: "集群排障",
      triggers: ["k3s", "pod"],
      mental_model: "先查日志再看事件",
    });
    const text = readableMemory(scenario);
    expect(text).toContain("集群排障");
    expect(text).not.toMatch(/^\s*\{/);
    expect(readableMemory("普通规则文本")).toBe("普通规则文本");
  });

  it("learning eval computes Monday week starts, before/after rule rates, and regression detection", () => {
    // 2026-11-11 is Wednesday -> Monday is 2026-11-09
    expect(weekStartDate(Date.UTC(2026, 10, 11, 4, 0), 8 * 3600_000)).toBe("2026-11-09");

    const start = Date.UTC(2026, 10, 9);
    const end = Date.UTC(2026, 10, 16);
    expect(ruleMetrics([], start, end)).toMatchObject({ rules: 0, week_corrections: 0 });

    const mkWeek = (w: string, learned: number, prompts = 100) =>
      ({
        id: crypto.randomUUID(),
        userId: "u1",
        week: w,
        trigger: "scheduled",
        metrics: { prompts, learned_per_100: learned },
        createdAt: w,
      }) as unknown as Parameters<typeof regression>[0][number];

    // Weeks ordered newest-first; steady low weeks -> no regression
    expect(regression([mkWeek("2026-11-02", 1.2), mkWeek("2026-10-26", 1), mkWeek("2026-10-19", 1), mkWeek("2026-10-12", 1)])).toBeNull();
    // Sharp spike well above median -> flagged
    const spiked = regression([mkWeek("2026-11-02", 8), mkWeek("2026-10-26", 1), mkWeek("2026-10-19", 1), mkWeek("2026-10-12", 1)]);
    expect(spiked).not.toBeNull();
  });

  it("extractedRecently defers re-extraction within GRAPH_MIN_INTERVAL", () => {
    expect(extractedRecently({ metadata: {} })).toBe(false);
    expect(extractedRecently({ metadata: { _graph_at: Date.now() / 1000 - 30 } })).toBe(true);
    expect(extractedRecently({ metadata: { _graph_at: Date.now() / 1000 - 3600 } })).toBe(false);
  });

  it("classifyApp maps common apps to categories", () => {
    expect(classifyApp("Visual Studio Code")).toBeTruthy();
    expect(classifyApp("WeChat")).toBeTruthy();
  });

  it("backfill status registry stores and returns per-user status", async () => {
    const uid = crypto.randomUUID();
    setBackfillStatus(uid, { status: "running", progress: 42 });
    const st = await getBackfillStatus(uid);
    expect(st.status).toBe("running");
    expect(st.progress).toBe(42);
  });
});

describe.skipIf(!TEST_DB)("daily digest rebake, graph extraction, memory sweep/tree, life rhythm, and prompt dedupe (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let macId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "viewer", llmSettings: OWN_LLM });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    macId = crypto.randomUUID();
    await ctx.db.insert(machines).values({
      id: macId,
      name: "mini (Darwin)",
      collectorTokenHash: "tok-bg-mini",
      userId: user.id,
      lastHeartbeat: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("generateDailySummaryFromDigests & runDailyDigest keep existing report when a conversation summary fails on rebake", async () => {
    const longDigest = "需求与实现细节 ".repeat(60);
    const convs = [
      { tool_id: "claude_code", title: "c0", digest: longDigest },
      { tool_id: "claude_code", title: "c1", digest: longDigest },
    ];

    // requireComplete=true aborts if any single conversation summary fails
    const spyFail = vi
      .spyOn(aiProvider, "callPlainChat")
      .mockResolvedValueOnce("摘要一")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("不应合并");
    const rebakeRes = await generateDailySummaryFromDigests(ctx.settings, null, "2026-11-08", convs, {
      user,
      requireComplete: true,
    });
    expect(rebakeRes).toBeNull();
    expect(spyFail).toHaveBeenCalledTimes(2);
    spyFail.mockRestore();

    // requireComplete=false (first bake) falls back to truncated digest and merges
    const spyPartial = vi
      .spyOn(aiProvider, "callPlainChat")
      .mockResolvedValueOnce("摘要一")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("首版日报");
    const firstRes = await generateDailySummaryFromDigests(ctx.settings, null, "2026-11-08", convs, {
      user,
      requireComplete: false,
    });
    expect(firstRes).toBe("首版日报");
    expect(spyPartial).toHaveBeenCalledTimes(3);
    spyPartial.mockRestore();

    // Full runDailyDigest keeps existing 23:30 report untouched when rebake fails
    const todayStr = new Date().toISOString().slice(0, 10);
    const docId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      machineId: macId,
      relativePath: "s/daily.jsonl",
      category: "conversation",
      contentType: "jsonl",
      title: "日报会话",
      content: longDigest,
      contentHash: "h-daily",
      fileSizeBytes: longDigest.length,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "done",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(conversationMessages).values({
      documentId: docId,
      lineNumber: 1,
      role: "user",
      messageType: "user",
      content: longDigest,
      metadata: {},
      timestamp: new Date().toISOString(),
    });
    await ctx.db.insert(dailySummaries).values({
      id: crypto.randomUUID(),
      userId: user.id,
      summaryDate: todayStr,
      toolId: null,
      title: `${todayStr} 日报`,
      summary: "23:30 的日报",
    });

    vi.spyOn(aiProvider, "callPlainChat").mockResolvedValue(null);
    await runDailyDigest({ db: ctx.db, settings: ctx.settings, redis: () => null }, 0);
    const [row] = await ctx.db
      .select()
      .from(dailySummaries)
      .where(eq(dailySummaries.userId, user.id))
      .limit(1);
    expect(row?.summary).toBe("23:30 的日报");
  });

  it("extractKnowledgeFromDocument leaves old observations intact on LLM failure and skips when locked", async () => {
    const docId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId,
      toolId: "claude_code",
      machineId: macId,
      relativePath: "notes/graph.md",
      category: "memory",
      contentType: "markdown",
      title: "graph doc",
      content: "Memento uses PostgreSQL and pgvector for vector search.",
      contentHash: "h-graph",
      fileSizeBytes: 55,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "done",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    const entId = crypto.randomUUID();
    await ctx.db.insert(knowledgeEntities).values({
      id: entId,
      userId: user.id,
      name: "Memento",
      entityType: "project",
      summary: "old",
    });
    await ctx.db.insert(knowledgeObservations).values({
      id: crypto.randomUUID(),
      entityId: entId,
      sourceDocumentId: docId,
      content: "kept observation",
    });

    // 1) Locked by another replica -> skipped without touching observations
    vi.spyOn(cluster, "mutex").mockResolvedValueOnce(null);
    const [docRow] = await ctx.db.select().from(documents).where(eq(documents.id, docId)).limit(1);
    expect(await extractKnowledgeFromDocument(ctx.db, ctx.settings, null, docRow!, user.id)).toBe(0);

    // 2) Failed LLM -> marks document failed, leaves old observation untouched
    vi.spyOn(aiProvider, "callPlainChat").mockResolvedValueOnce(null);
    expect(await extractKnowledgeFromDocument(ctx.db, ctx.settings, null, docRow!, user.id)).toBe(0);
    const obsAfterFail = await ctx.db
      .select()
      .from(knowledgeObservations)
      .where(eq(knowledgeObservations.sourceDocumentId, docId));
    expect(obsAfterFail).toHaveLength(1);
    expect(obsAfterFail[0]?.content).toBe("kept observation");
  });

  it("sweepDormant sleeps unused pitfalls sooner than other memories while keeping rules & manual memories active", async () => {
    const u2 = await addUser(ctx.db, { role: "viewer" });
    const daysAgo = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();
    const pitId = crypto.randomUUID();
    const factId = crypto.randomUUID();
    const ruleId = crypto.randomUUID();
    const manualId = crypto.randomUUID();
    await ctx.db.insert(userMemories).values([
      {
        id: pitId,
        userId: u2.id,
        category: "pitfall",
        key: "unused_pit",
        content: "stale pitfall",
        confidence: 0.8,
        source: "dreaming",
        status: "active",
        isFolder: false,
        recallCount: 0,
        createdAt: daysAgo(40),
        updatedAt: daysAgo(40),
      },
      {
        id: factId,
        userId: u2.id,
        category: "fact",
        key: "recent_fact",
        content: "still fresh fact",
        confidence: 0.8,
        source: "dreaming",
        status: "active",
        isFolder: false,
        recallCount: 0,
        createdAt: daysAgo(40),
        updatedAt: daysAgo(40),
      },
      {
        id: ruleId,
        userId: u2.id,
        category: "rule",
        key: "always_rule",
        content: "always active rule",
        confidence: 0.9,
        source: "dreaming",
        status: "active",
        isFolder: false,
        recallCount: 0,
        createdAt: daysAgo(200),
        updatedAt: daysAgo(200),
      },
      {
        id: manualId,
        userId: u2.id,
        category: "fact",
        key: "manual_fact",
        content: "manual stays active",
        confidence: 1.0,
        source: "manual",
        status: "active",
        isFolder: false,
        recallCount: 0,
        createdAt: daysAgo(200),
        updatedAt: daysAgo(200),
      },
    ]);

    const swept = await sweepDormant(ctx.db, u2);
    expect(swept).toBe(1);

    const rows = await ctx.db.select().from(userMemories).where(eq(userMemories.userId, u2.id));
    const statusById = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(statusById[pitId]).toBe("dormant");
    expect(statusById[factId]).toBe("active");
    expect(statusById[ruleId]).toBe("active");
    expect(statusById[manualId]).toBe("active");
  });

  it("GET /api/memory/core/tree nests folders and /core/markdown?exclude=... omits and counts excluded categories", async () => {
    const folderId = crypto.randomUUID();
    await ctx.db.insert(userMemories).values([
      {
        id: folderId,
        userId: user.id,
        category: "rule",
        key: "rules_dir",
        content: "规则目录",
        confidence: 1.0,
        source: "manual",
        status: "active",
        isFolder: true,
        treePath: "/rules",
      },
      {
        id: crypto.randomUUID(),
        userId: user.id,
        parentId: folderId,
        category: "rule",
        key: "cn_only",
        content: "始终用中文回复",
        confidence: 1.0,
        source: "manual",
        status: "active",
        isFolder: false,
        treePath: "/rules/cn_only",
      },
      {
        id: crypto.randomUUID(),
        userId: user.id,
        category: "pitfall",
        key: "pit_1",
        content: "被排除的避坑条目",
        confidence: 0.9,
        source: "dreaming",
        status: "active",
        isFolder: false,
      },
    ]);

    const treeRes = await ctx.app.request("/api/memory/core/tree", { headers: auth });
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as { tree?: Array<{ id: string; children?: Array<{ key: string }> }> };
    const folder = (tree.tree ?? []).find((n) => n.id === folderId);
    expect(folder?.children?.some((c) => c.key === "cn_only")).toBe(true);

    const mdRes = await ctx.app.request("/api/memory/core/markdown?exclude=pitfall", { headers: auth });
    expect(mdRes.status).toBe(200);
    const { markdown } = (await mdRes.json()) as { markdown: string };
    expect(markdown).toContain("始终用中文回复");
    expect(markdown).not.toContain("被排除的避坑条目");
    expect(markdown).toContain("未列出：pitfall 1 条");
  });

  it("life rhythm records cross-midnight sleep hours, syncs collector slices, and queries recent window", async () => {
    const row = await recordDailyRhythm(ctx.db, null, user, {
      logDate: "2026-11-10",
      appUsages: [{ name: "Visual Studio Code", minutes: 180 }],
      bedtime: "23:30",
      wakeupTime: "07:00",
    });
    expect(row.sleepHours).toBeCloseTo(7.5, 1);

    const synced = await syncRhythmsFromCollector(ctx.db, ctx.settings, null, user, 7, -480);
    expect(synced.length).toBeGreaterThanOrEqual(1);

    const recent = (await getRecentRhythms(ctx.db, ctx.settings, null, user, 365)) as unknown[];
    expect(recent.length).toBeGreaterThanOrEqual(1);
  });

  it("countPrompts counts real user messages within window", async () => {
    const start = new Date(Date.now() - 86400_000).toISOString();
    const end = new Date(Date.now() + 86400_000).toISOString();
    const n = await countPrompts(ctx.db, user.id, start, end);
    expect(n).toBeGreaterThanOrEqual(1);
  });
});
