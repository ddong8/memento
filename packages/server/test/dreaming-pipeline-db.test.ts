import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { dailySummaries, dreamJournals, knowledgeEntities, userMemories } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_dreaming_service.py (the async half, against a real database): the nightly dreaming —
// a reflection that promotes a memory and a relation, an answer cut into broken JSON reported as such (not dressed
// up), a night with nothing to consolidate writing no journal (but an asked-for run still does), a hand-written
// memory never overwritten, and a newly discovered domain scenario registered for the mind resonance block
// (2026-12-04).
const llm = vi.hoisted(() => ({ answer: "{}", calls: [] as { maxTokens?: number }[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  getAiProviders: () => [{ name: "t", baseUrl: "http://x", apiKey: "k", model: "m", timeout: 1 }],
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, _m: unknown, opts: { maxTokens?: number } = {}) => (llm.calls.push(opts), llm.answer)),
}));
const ds = await import("../src/services/dreaming-service");
const { getAllScenarios } = await import("../src/services/mind-resonance-service");

describe.skipIf(!TEST_DB)("the nightly dreaming (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    llm.answer = "{}";
    llm.calls.length = 0;
  });

  const dayOf = async (u: { id: string }) =>
    ctx.db.insert(dailySummaries).values({ id: crypto.randomUUID(), userId: u.id, summaryDate: new Date().toISOString().slice(0, 10), title: "今日工作小结", summary: "完成了 Windows 自动更新修复" });
  const run = (u: Awaited<ReturnType<typeof addUser>>, skipIfEmpty = false) => ds.runDreamingPipeline(ctx.db, ctx.settings, null, u, { daysBack: 1, skipIfEmpty });
  const metrics = (j: { stageMetrics: unknown }) => j.stageMetrics as Record<string, unknown>;

  it("a reflection promotes a memory and a relation into the journal", async () => {
    const u = await addUser(ctx.db);
    await dayOf(u);
    llm.answer = JSON.stringify({
      light_sleep_notes: "清洗了会话与工具日志",
      rem_reflections: "发现用户致力于构建高性能桌面端记忆伴侣",
      deep_consolidations: "正式固化两项开发规范与架构决策",
      promoted_memories: [{ category: "rule", key: "windows_update_policy", content: "Windows 更新必须使用 .zip 在位热替换", confidence: 0.95 }],
      discovered_relations: [{ source: "Windows更新", target: "PowerShell", relation: "uses" }],
    });
    const j = (await run(u))!;
    expect([metrics(j).promoted_count, metrics(j).llm]).toEqual([1, "ok"]);
    expect(j.lightSleepNotes).toContain("清洗了会话与工具日志");
    expect(j.reportMarkdown).toContain("Windows 更新必须使用 .zip 在位热替换");
    const [mem] = await ctx.db.select().from(userMemories).where(and(eq(userMemories.userId, u.id), eq(userMemories.category, "rule")));
    expect(mem!.content).toContain(".zip");
    const ents = (await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.userId, u.id))).map((e) => e.name).sort();
    expect(ents).toEqual(["PowerShell", "Windows更新"]);
  });

  it("an answer cut into broken JSON is reported, not dressed up", async () => {
    const u = await addUser(ctx.db);
    await dayOf(u);
    llm.answer = '{"light_sleep_notes": "清洗了会话", "promoted_memories": [{"category": "rule", "content": "Windows 更';
    const j = (await run(u))!;
    expect(llm.calls.some((c) => c.maxTokens === 4096)).toBe(true);
    expect([metrics(j).llm, metrics(j).promoted_count]).toEqual(["unparsed", 0]);
    expect(j.remReflections).toContain("不是有效的 JSON");
    expect(j.deepConsolidations).toContain("没有沉淀新的长期记忆");
  });

  it("a night with nothing to consolidate writes no journal and asks no model; an asked-for run still writes one", async () => {
    const u = await addUser(ctx.db);
    expect(await run(u, true)).toBeNull();
    expect(await ctx.db.select().from(dreamJournals).where(eq(dreamJournals.userId, u.id))).toEqual([]);
    const j = (await run(u))!;
    expect(metrics(j).scanned_items).toBe(0);
    expect(await ctx.db.select().from(dreamJournals).where(eq(dreamJournals.userId, u.id))).toHaveLength(1);
    expect(llm.calls).toEqual([]);
  });

  it("a hand-written memory is never overwritten by the dream", async () => {
    const u = await addUser(ctx.db);
    await dayOf(u);
    const [manual] = await ctx.db.insert(userMemories).values({ id: crypto.randomUUID(), userId: u.id, category: "rule", key: "deploy_policy", content: "只走 GitOps", confidence: 1, source: "manual", treePath: "/rules/deploy", isFolder: false }).returning();
    llm.answer = JSON.stringify({ promoted_memories: [{ category: "rule", key: "deploy_policy", content: "可以手动 kubectl apply", confidence: 0.95 }] });
    const j = (await run(u))!;
    const [after] = await ctx.db.select().from(userMemories).where(eq(userMemories.id, manual!.id));
    expect([after!.content, after!.source]).toEqual(["只走 GitOps", "manual"]);
    expect(metrics(j).promoted_count).toBe(0);
    expect(j.reportMarkdown).toContain("保留手写");
  });

  it("a newly discovered domain scenario is saved and registered for the mind resonance block", async () => {
    const u = await addUser(ctx.db);
    await dayOf(u);
    llm.answer = JSON.stringify({
      light_sleep_notes: "清洗量子计算与分子动力学对话记录",
      promoted_memories: [],
      discovered_relations: [],
      discovered_scenarios: [{ id: "quantum_chem", name: "量子化学模拟与DFT计算", keywords: ["dft", "gaussian", "orca", "基组"], mindset: "收敛精度第一，严禁盲目加大基组；基准测试先行。", target_project: "quantum_orca", anchors: ["DFT", "ORCA", "Gaussian"], defense_rules: ["1) 计算前必须先进行小基组预优化。"], device_affinity: "linux" }],
    });
    const j = (await run(u))!;
    expect(metrics(j).discovered_scenarios).toBe(1);
    expect(j.reportMarkdown).toContain("量子化学模拟与DFT计算");
    const scen = getAllScenarios(u.id).find((s) => s.id === "quantum_chem");
    expect(scen?.target_project).toBe("quantum_orca");
    const [saved] = await ctx.db.select().from(userMemories).where(and(eq(userMemories.userId, u.id), eq(userMemories.category, "resonance_scenario")));
    expect(saved!.key).toBe("scenario_quantum_chem");
  });
});
