import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { documents, machines, sessionReviews, tools, userMemories, userProfiles } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_memory_vectors.py: every active memory gets a vector (written without touching
// updated_at, never over an edit made meanwhile), reconcile compares a new memory with the closest ones rather than
// the most recently touched (11-09: "pytest isn't on PATH" never met "no pytest on macOS" among 144 pitfalls), and a
// merged duplicate pitfall's hits count for the one it was merged into (2026-12-04).
const DIM = 1024;
const vec = (...weights: [number, number][]) => {
  const v = new Array<number>(DIM).fill(0);
  for (const [axis, w] of weights) v[axis] = w;
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
  return v.map((x) => x / n);
};
const embed = vi.hoisted(() => ({ fn: null as null | ((texts: string[]) => number[][] | null), calls: [] as string[][] }));
const judge = vi.hoisted(() => ({ prompts: [] as string[], answer: ((_p: string) => '{"actions": []}') as (p: string) => string }));
vi.mock("../src/services/embedding", async (orig) => ({
  ...(await orig<typeof import("../src/services/embedding")>()),
  callEmbeddingServer: vi.fn(async (_s: unknown, _r: unknown, texts: string[]) => (embed.calls.push(texts), embed.fn ? embed.fn(texts) : null)),
}));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => {
    const p = messages[1]!.content;
    judge.prompts.push(p);
    return judge.answer(p);
  }),
}));
const mv = await import("../src/services/memory-vectors");
const ml = await import("../src/services/memory-lifecycle");
const rs = await import("../src/services/retrospective-service");

const pit = (title: string, symptom = "报错", fix = "解法", project: string | null = "memento") => rs.formatPitfall({ title, symptom, cause: "原因", fix }, project);
const PYTEST_OLD = pit("macOS 上找不到 pytest 命令", "zsh:1: command not found: pytest", "用 .venv/bin/pytest");
const PYTEST_NEW = pit("pytest 不在 PATH 导致测试命令找不到", "which pytest 找不到", "改用 ./server/.venv/bin/pytest");
const AMP_OLD = pit("PowerShell 里用 & 串联命令报 ParserError", "ParserError: AmpersandNotAllowed", "改用 ;", "webrtc-desktop");

describe.skipIf(!TEST_DB)("memory vectors (Postgres with pgvector)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(async () => {
    embed.fn = null;
    embed.calls.length = 0;
    judge.prompts.length = 0;
    judge.answer = () => '{"actions": []}';
    await ctx.sql.unsafe("DELETE FROM user_memories");
  });

  const memory = async (userId: string, content: string, o: { category?: string; status?: string; embedding?: number[] | null; folder?: string; isFolder?: boolean; at?: Date } = {}) => {
    const category = o.category ?? "pitfall";
    const at = o.at?.toISOString();
    const [m] = await ctx.db
      .insert(userMemories)
      .values({
        id: crypto.randomUUID(), userId, category, key: crypto.randomUUID().slice(0, 60), content, source: "outcome", confidence: 1, status: o.status ?? "active",
        embedding: o.embedding ?? null, isFolder: o.isFolder ?? false, treePath: `/${category}/${o.folder ?? "memento"}/${crypto.randomUUID().slice(0, 8)}`,
        ...(at ? { createdAt: at, updatedAt: at } : {}),
      })
      .returning();
    return m!;
  };
  const row = async (id: string) => (await ctx.db.select().from(userMemories).where(eq(userMemories.id, id)))[0]!;

  it("backfill embeds active memories without a vector, not dormant ones or folders, and keeps updated_at", async () => {
    const u = await addUser(ctx.db);
    const longAgo = new Date("2026-10-11T00:00:00Z");
    const todo = await memory(u.id, "a".repeat(900), { at: longAgo });
    const has = await memory(u.id, "已有向量", { embedding: vec([5, 1]) });
    const asleep = await memory(u.id, "没人用", { status: "dormant" });
    const folder = await memory(u.id, "文件夹", { isFolder: true });
    embed.fn = (texts) => texts.map(() => vec([0, 1]));
    expect(await mv.backfillMemoryVectors(ctx.db, ctx.settings, null)).toEqual({ missing: 1, embedded: 1 });
    expect(embed.calls).toEqual([["a".repeat(mv.EMBED_CHARS)]]);
    const t = await row(todo.id);
    expect(t.embedding).not.toBeNull();
    expect(new Date(t.updatedAt).getTime()).toBe(longAgo.getTime());
    expect((await row(asleep.id)).embedding).toBeNull();
    expect((await row(folder.id)).embedding).toBeNull();
    expect((await row(has.id)).embedding).not.toBeNull();
  });

  it("the provider down writes nothing; a memory edited meanwhile is left for the next pass", async () => {
    const u = await addUser(ctx.db);
    const m = await memory(u.id, "a");
    expect(await mv.embedMemories(ctx.db, ctx.settings, null, [m])).toBe(0);
    expect((await row(m.id)).embedding).toBeNull();
    embed.fn = (texts) => texts.map(() => vec([0, 1]));
    expect(await mv.embedMemories(ctx.db, ctx.settings, null, [{ ...m, content: "the text before an edit" }])).toBe(0);
    expect((await row(m.id)).embedding).toBeNull();
  });

  it("nearest keeps to the user, the category, active ones and the threshold, closest first", async () => {
    const u = await addUser(ctx.db);
    const other = await addUser(ctx.db);
    const close = await memory(u.id, "a", { embedding: vec([0, 0.95], [1, 0.31]) });
    const closer = await memory(u.id, "b", { embedding: vec([0, 1]) });
    await memory(u.id, "far", { embedding: vec([0, 0.5], [1, 0.87]) });
    await memory(u.id, "rule", { category: "rule", embedding: vec([0, 1]) });
    await memory(u.id, "asleep", { status: "dormant", embedding: vec([0, 1]) });
    await memory(other.id, "theirs", { embedding: vec([0, 1]) });
    const itself = await memory(u.id, "self", { embedding: vec([0, 1]) });
    const found = await mv.nearestMemories(ctx.db, u.id, vec([0, 1]), { categories: ["pitfall"], exclude: [itself.id] });
    expect(found.map((m) => m.id)).toEqual([closer.id, close.id]);
  });

  it("reconcile merges a reworded pitfall from beyond the recent window: the closest come first", async () => {
    const u = await addUser(ctx.db);
    const now = Date.now();
    const old = await memory(u.id, PYTEST_OLD, { embedding: vec([0, 1], [1, 0.2]), at: new Date(now - 29 * 86400_000) });
    for (let n = 0; n < 90; n++) await memory(u.id, pit(`无关的坑 ${n}`), { embedding: vec([7 + (n % 50), 1]), at: new Date(now - 2 * 86400_000 - n * 60_000) });
    const fresh = await memory(u.id, PYTEST_NEW, { at: new Date(now - 3 * 3600_000) });
    const amp = await memory(u.id, AMP_OLD, { folder: "webrtc-desktop", embedding: vec([1, 1]), at: new Date(now - 40 * 86400_000) });
    embed.fn = (texts) => {
      expect(texts).toEqual([PYTEST_NEW]);
      return [vec([0, 1])];
    };
    judge.answer = (p) => {
      const ref = (content: string) => new RegExp(`^([NE]\\d+) \\[[^\\]]*\\] ${content.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m").exec(p)?.[1];
      const [n, e] = [ref(PYTEST_NEW), ref(PYTEST_OLD)];
      return JSON.stringify({ actions: n && e ? [{ type: "duplicate", keep: e, drop: [n], reason: "同一个坑" }] : [] });
    };
    const out = await ml.reconcile(ctx.db, ctx.settings, null, u, now - 86400_000);
    expect(out.superseded).toBe(1);
    const f = await row(fresh.id);
    expect([f.status, f.supersededBy]).toEqual(["superseded", old.id]);
    expect((await row(old.id)).status).toBe("active");
    const prompt = judge.prompts.find((p) => p.includes(PYTEST_NEW.slice(0, 20)))!;
    const lines = prompt.split("\n").filter((l) => /^E\d+ /.test(l));
    expect(lines[0]).toContain(PYTEST_OLD.slice(0, 20)); // closest first, though 90 others were touched more recently
    expect(prompt).not.toContain(AMP_OLD.slice(0, 20)); // not close, another project: not pulled in
    expect(lines).toHaveLength(80);
    expect(amp.id).toBeTruthy();
  });

  it("a newer fact in another category supersedes the old one, and the old line leaves the published profile (#30)", async () => {
    const u = await addUser(ctx.db);
    const now = Date.now();
    const OLD = "那台 Oracle ARM 机器是 4C24G";
    const NEW = "Oracle Always Free 额度已缩到 2C12G，那台机器实测也是 2C12G";
    const rule = await memory(u.id, OLD, { category: "rule", embedding: vec([3, 1], [4, 0.1]), at: new Date(now - 20 * 86400_000) });
    await ctx.db.update(userMemories).set({ source: "correction" }).where(eq(userMemories.id, rule.id));
    const fact = await memory(u.id, NEW, { category: "project", at: new Date(now - 3600_000) });
    const far = await memory(u.id, "无关的规矩：回复用中文", { category: "rule", embedding: vec([9, 1]), at: new Date(now - 10 * 86400_000) });
    await ctx.db.insert(userProfiles).values({ id: crypto.randomUUID(), userId: u.id, status: "published", version: 1, content: `## 关于我\n\n### 铁律\n- ${OLD}\n- 回复用中文\n`, stats: {} });
    embed.fn = (texts) => texts.map(() => vec([3, 1]));
    judge.answer = (p) => {
      const ref = (c: string) => new RegExp(`^([NE]\\d+) \\[[^\\]]*\\] ${c.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m").exec(p)?.[1];
      const [n, e] = [ref(NEW), ref(OLD)];
      return JSON.stringify({ actions: n && e ? [{ type: "conflict", keep: n, drop: [e], reason: "实测已是 2C12G" }] : [] });
    };
    const out = await ml.reconcile(ctx.db, ctx.settings, null, u, now - 86400_000);
    const prompt = judge.prompts.find((p) => p.includes(NEW.slice(0, 12)))!;
    expect(prompt).toContain(OLD); // a rule, compared with a project fact
    expect(prompt).not.toContain("无关的规矩");
    expect(out.superseded).toBe(1);
    expect([(await row(rule.id)).status, (await row(rule.id)).supersededBy]).toEqual(["superseded", fact.id]);
    expect(out.profile_updated).toBe(true);
    const [latest] = await ctx.db.select().from(userProfiles).where(eq(userProfiles.userId, u.id)).orderBy(desc(userProfiles.version)).limit(1);
    expect(latest!.content).not.toContain("4C24G");
    expect(latest!.content).toContain("- 回复用中文");
    expect(far.id).toBeTruthy();
  });

  it("a merged duplicate pitfall's hits count for the one kept, once per session", async () => {
    const u = await addUser(ctx.db);
    const [mac] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: `dev-${crypto.randomUUID().slice(0, 6)}`, userId: u.id }).returning();
    const keep = await memory(u.id, PYTEST_OLD);
    const dup = await memory(u.id, PYTEST_NEW, { status: "superseded" });
    await ctx.db.update(userMemories).set({ supersededBy: keep.id }).where(eq(userMemories.id, dup.id));
    const dup2 = await memory(u.id, pit("pytest 命令找不到", "command not found: pytest"), { status: "superseded" });
    await ctx.db.update(userMemories).set({ supersededBy: dup.id }).where(eq(userMemories.id, dup2.id)); // merged into one merged later
    const sessions = [
      { pitfalls_seen: [dup.id] },
      { pitfalls_added: [dup2.id] },
      { pitfalls_added: [keep.id] }, // where it was first recorded: not "again"
      { pitfalls_seen: [keep.id], pitfalls_added: [dup.id] },
    ];
    for (const [n, result] of sessions.entries()) {
      const [d] = await ctx.db
        .insert(documents)
        .values({ id: crypto.randomUUID(), machineId: mac!.id, toolId: "claude_code", category: "conversation", contentType: "jsonl", relativePath: `s${n}-${crypto.randomUUID()}.jsonl`, contentHash: `h${n}`, fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 })
        .returning();
      await ctx.db.insert(sessionReviews).values({ documentId: d!.id, userId: u.id, messageCount: 10, outcome: "done", result, reviewedAt: new Date(Date.now() - (n + 1) * 86400_000).toISOString() });
    }
    const found = await rs.devicePitfalls(ctx.db, null, u);
    expect(found[mac!.id]!.map((p) => [p.id, p.hits])).toEqual([[keep.id, 3]]);
    expect(found[mac!.id]![0]!.content).toBe(PYTEST_OLD);
    expect((await rs.reviewStats(ctx.db, u, 7)).pitfall_repeats).toBe(3);
  });
});
