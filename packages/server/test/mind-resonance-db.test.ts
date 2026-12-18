import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { cacheGet, cacheSet } from "../src/cache";
import { knowledgeEntities, knowledgeObservations, projects, userMemories, userProfiles } from "../src/db/pulled/schema";
import {
  getAllScenarios,
  getSessionLiveRules,
  getUserDurableCorrections,
  loadDynamicScenariosFromDb,
  recordOnlineGraphObservation,
  saveSessionLiveRules,
  senseResonance,
} from "../src/services/mind-resonance-service";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_mind_resonance.py (the async half, against a real database instead of mocked
// sessions): what the 心领神会 block picks for a request — entities near the target project, terms from what the user
// asked (not a continuation's carried context), rare pitfall terms over common ones, the most relevant scoped rules
// first — plus live correction rules across replicas and Redis outages, online graph observations, and learned
// scenarios reloading. TS keeps learned scenarios per user (Python had one global list): a deliberate change (2026-12-04).
const REDIS = process.env.MEMENTO_TEST_REDIS_URL;

describe.skipIf(!TEST_DB)("what the mind resonance block picks (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const entity = (userId: string, name: string, summary: string, entityType = "project") =>
    ctx.db.insert(knowledgeEntities).values({ id: crypto.randomUUID(), userId, name, entityType, summary, aliases: [] });
  const memory = (userId: string, key: string, content: string, category = "pitfall", treePath = "/pitfall/memento/x") =>
    ctx.db.insert(userMemories).values({ id: crypto.randomUUID(), userId, key, content, category, treePath, confidence: 1, source: "test", isFolder: false });
  const sense = (userId: string, query: string, project: string | null = null, extra: { limitEntities?: number; limitPitfalls?: number } = {}) =>
    senseResonance(ctx.db, null, { id: userId }, { query, project, action: "agent", ...extra });

  it("entities near the target project rank first on the same term overlap", async () => {
    const u = await addUser(ctx.db);
    await entity(u.id, "PubchemService", "PubChem 化合物与逆合成服务");
    await entity(u.id, "MementoDesktop", "Memento 桌面端记忆助手");
    const res = await sense(u.id, "service desktop", "memento", { limitEntities: 2 });
    expect(res.entities.map((e) => e.name)).toEqual(["MementoDesktop", "PubchemService"]);
  });

  it("matches what the user asked: a continuation's carried context isn't searched, a project id resolves to its name", async () => {
    const u = await addUser(ctx.db);
    const [p] = await ctx.db.insert(projects).values({ id: crypto.randomUUID(), slug: `memento-${u.id.slice(0, 6)}`, title: "memento", visibility: "private" }).returning();
    await entity(u.id, "Hermes Agent", "旧事", "tool");
    await entity(u.id, "部署流水线", "GitOps 部署", "tool");
    const continued = "【前序会话核心记忆快照（原会话 ID: aa549791...）】\n- Hermes Agent 旧事\n\n【执行规则】\nx\n\n当前用户指令：\n部署完了吗";
    const res = await sense(u.id, continued, p!.id);
    expect(res.entities.map((e) => e.name)).toEqual(["部署流水线"]);
    expect(res.scenario.id).toBe("devops_release");
  });

  it("rare terms outrank common ones in pitfalls", async () => {
    const u = await addUser(ctx.db);
    for (let i = 0; i < 5; i++) await memory(u.id, `stuck_${i}`, `脚本卡住了 ${i}`);
    await memory(u.id, "fleet_stalled", "Fleet 不部署：代理单出口", "pitfall", "/pitfall/memento/y");
    const res = await sense(u.id, "fleet 卡住", "memento", { limitPitfalls: 2 });
    expect(res.pitfalls[0]!.key).toBe("fleet_stalled");
  });

  it("generic requests inject no pitfalls; requests naming something get its pitfalls (test_entity_canon)", async () => {
    const u = await addUser(ctx.db);
    await memory(u.id, "fleet_stalled", "Fleet 不部署：代理单出口，推送后一直不同步");
    await memory(u.id, "launchd_nas", "launchd 备份连不上 NAS：本地网络隐私权限");
    await memory(u.id, "verify_first", "完成前先验证，继续执行前先确认部署状态", "rule");
    await memory(u.id, "release_tag", "发版 tag 必须等于 package.json 的 version");
    for (let i = 0; i < 10; i++) await memory(u.id, `misc_${i}`, `开始处理任务 ${i}，部署完成后检查`);
    for (const q of ["完成了吗", "继续", "开始吧", "全部完成了吗", "好的", "test", "部署到线上"]) {
      expect((await sense(u.id, q, "memento")).pitfalls, q).toEqual([]);
    }
    expect((await sense(u.id, "fleet 卡住了，push 后不部署", "memento")).pitfalls.map((p) => p.key)).toEqual(["fleet_stalled"]);
    expect((await sense(u.id, "launchd 备份连不上 NAS")).pitfalls.map((p) => p.key)).toEqual(["launchd_nas"]);
  });

  it("the most relevant scoped rules come first", async () => {
    const u = await addUser(ctx.db);
    await ctx.db.insert(userProfiles).values({
      id: crypto.randomUUID(), userId: u.id, status: "published", version: 1, stats: {},
      content: "## 关于我\n- 中文回复\n\n### 只在对应项目里适用\n\n#### memento\n- 技术选型参考 Paseo。\n- 客户端界面需美化。\n- 发布等操作直接帮我做完，部署后确认状态。\n",
    });
    const res = await sense(u.id, "部署 发布", "memento");
    expect(res.scoped_rules[0]).toMatch(/^发布等操作直接帮我做完/);
    expect(res.scoped_rules).toHaveLength(3);
  });

  it("an online observation creates its entity once, isn't stored twice, and drops the cached resonance", async () => {
    const u = await addUser(ctx.db);
    await cacheSet(null, `memory:resonance:${u.id}:q1`, { x: 1 }, 60);
    const obs = await recordOnlineGraphObservation(ctx.db, null, u.id, "FastAPI", "异步路由改造成功", { entityType: "technology" });
    expect(obs!.content).toBe("异步路由改造成功");
    expect(await cacheGet(null, `memory:resonance:${u.id}:q1`)).toBeNull();
    const again = await recordOnlineGraphObservation(ctx.db, null, u.id, "FastAPI", "异步路由改造成功", { entityType: "technology" });
    expect(again!.id).toBe(obs!.id);
    const ents = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.userId, u.id));
    expect(ents.map((e) => [e.name, e.entityType])).toEqual([["FastAPI", "technology"]]);
    expect(await ctx.db.select().from(knowledgeObservations).where(eq(knowledgeObservations.entityId, ents[0]!.id))).toHaveLength(1);
  });

  it("learned scenarios: a full reload drops ones no longer saved, built-ins stay, one user's load leaves others alone", async () => {
    const a = await addUser(ctx.db);
    const b = await addUser(ctx.db);
    const save = (userId: string, sid: string) => memory(userId, `scenario_${sid}`, JSON.stringify({ id: sid, name: sid, keywords: [sid] }), "resonance_scenario", "/scenario");
    await save(a.id, "proj_a");
    await save(a.id, "proj_b");
    await save(b.id, "proj_c");
    await loadDynamicScenariosFromDb(ctx.db);
    expect(getAllScenarios(a.id).map((s) => s.id)).toEqual(expect.arrayContaining(["proj_a", "proj_b", "devops_release"]));
    expect(getAllScenarios(a.id).map((s) => s.id)).not.toContain("proj_c"); // per user

    await ctx.db.update(userMemories).set({ status: "archived" }).where(eq(userMemories.key, "scenario_proj_a"));
    await loadDynamicScenariosFromDb(ctx.db);
    const ids = getAllScenarios(a.id).map((s) => s.id);
    expect(ids).not.toContain("proj_a");
    expect(ids).toEqual(expect.arrayContaining(["proj_b", "devops_release"]));

    await loadDynamicScenariosFromDb(ctx.db, a.id); // one user's reload
    expect(getAllScenarios(b.id).map((s) => s.id)).toContain("proj_c");
  });
});

describe.skipIf(!REDIS)("live correction rules (Redis)", () => {
  let redis: Redis;
  beforeAll(() => {
    redis = new Redis(REDIS!);
  });
  afterAll(() => redis?.disconnect());
  beforeEach(async () => {
    await redis.flushdb();
  });
  const uid = () => crypto.randomUUID();

  it("an explicit 'from now on' rule goes durable at once; a plain one only once repeated in another conversation", async () => {
    const u = uid();
    expect(await saveSessionLiveRules(redis, u, "c1", ["切记不要回滚"])).toContain("切记不要回滚");
    expect(await getUserDurableCorrections(redis, u)).toContain("切记不要回滚");
    await saveSessionLiveRules(redis, u, "c1", ["回答时统一用中文"]);
    expect(await getSessionLiveRules(redis, u, "c1")).toContain("回答时统一用中文");
    expect(await getUserDurableCorrections(redis, u)).not.toContain("回答时统一用中文");
    await saveSessionLiveRules(redis, u, "c1", ["回答时统一用中文"]);
    expect(await getUserDurableCorrections(redis, u)).not.toContain("回答时统一用中文");
    await saveSessionLiveRules(redis, u, "c2", ["回答时统一用中文"]);
    expect(await getUserDurableCorrections(redis, u)).toContain("回答时统一用中文");
  });

  it("Redis decides for every replica; this process only covers an outage", async () => {
    const u = uid();
    await saveSessionLiveRules(redis, u, "conv", ["回答时统一用中文"]);
    expect(await getSessionLiveRules(redis, u, "conv")).toEqual(["回答时统一用中文"]);
    await redis.del(`session_live_rules:${u}:conv`); // expired or removed: gone everywhere, no stale copy here
    expect(await getSessionLiveRules(redis, u, "conv")).toEqual([]);

    const down = new Redis("redis://127.0.0.1:1", { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null });
    down.on("error", () => {});
    await saveSessionLiveRules(down, u, "conv", ["交付前必须先自测"]);
    expect(await getSessionLiveRules(down, u, "conv")).toEqual(["交付前必须先自测"]);
    down.disconnect();
  });
});

it("keeps independent standalone corrections and requires distinct conversations", async () => {
  const user = crypto.randomUUID();
  const rule = "回答时统一用中文";
  await Promise.all([saveSessionLiveRules(null, user, "one", [rule, rule]), saveSessionLiveRules(null, user, "one", ["切记保留原件"])]);
  expect(await getUserDurableCorrections(null, user)).toEqual(["切记保留原件"]);
  expect(await getSessionLiveRules(null, user, "one")).toHaveLength(2);
  await saveSessionLiveRules(null, user, "two", [rule]);
  expect(await getUserDurableCorrections(null, user)).toContain(rule);
  expect(await getUserDurableCorrections(null, user + "-other")).toEqual([]);
});
