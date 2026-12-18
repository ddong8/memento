import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deviceTasks } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_orchestrator_context.py: the AI orchestrator's context — automatic compaction of a
// long history (and a checkpoint reused without asking the model again), the in-loop compaction of a long run, and a
// 仅查资料 (ask_only) run refusing device tools. Porting found two things (2026-12-04): the in-loop compaction dropped
// messages one at a time, sending a tool result without the call it answers (refused by the API) or the history
// without the user's question; and a device tool the run didn't offer still ran when the model called it.
const llm = vi.hoisted(() => ({ summary: "### 对话核心目标\n- CHECKPOINT_MARKER_99 已定位 Mac mini PID 3007", calls: 0, replies: [] as Record<string, unknown>[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async () => (llm.calls++, llm.summary)),
  callChatCompletion: vi.fn(async () => [llm.replies.shift() ?? { choices: [{ message: { content: "好的" } }] }, { name: "t", model: "m" }]),
  streamChatCompletion: vi.fn(async function* () {
    yield { type: "delta", text: "好的" };
  }),
}));
const oc = await import("../src/services/orchestrator-context");
const orch = await import("../src/services/orchestrator");
const settings = (await import("../src/config")).loadSettings({ MEMENTO_SECRET_KEY: "k", MEMENTO_REMOTE_EXEC: "1" });

const turnsOf = (pairs: number, repeat = 1) =>
  Array.from({ length: pairs }, (_, i) => [
    { role: "user", content: `第 ${i + 1} 轮需求：排查服务端口与日志 ${"细节说明 ".repeat(repeat)}` },
    { role: "assistant", content: `第 ${i + 1} 轮结论：已在 Mac mini 上定位到 PID ${3000 + i}，路径 /Users/dev/app ${"分析内容 ".repeat(repeat)}` },
  ]).flat();
const wellFormed = (msgs: Record<string, unknown>[]) => {
  const open = new Set<string>();
  for (const m of msgs) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) for (const c of m.tool_calls as { id: string }[]) open.add(c.id);
    if (m.role === "tool" && !open.has(String(m.tool_call_id))) return false;
  }
  return true;
};

beforeEach(() => {
  llm.calls = 0;
  llm.replies.length = 0;
});

describe("the orchestrator's context", () => {
  it("overflow errors are told apart", () => {
    expect(oc.isContextOverflowError("context_length_exceeded")).toBe(true);
    expect(oc.isContextOverflowError("Prompt is too long")).toBe(true);
    expect(oc.isContextOverflowError("Connection refused")).toBe(false);
  });

  it("a long history is compacted once, and the checkpoint is reused without asking the model again", async () => {
    const turns = turnsOf(40, 120); // long enough to pass the auto-compaction threshold
    const first = await oc.prepareAiHistory(settings, null, turns, {});
    expect(first.autoCompacted).toBe(true);
    expect(first.summary).toContain("CHECKPOINT_MARKER_99");
    expect(first.newCompactState!.covered_turns).toBe(turns.length - oc.AI_RECENT_VERBATIM_TURNS);
    expect(first.messages.filter((m) => String(m.content).includes("CHECKPOINT_MARKER_99"))).toHaveLength(1); // injected once
    expect(llm.calls).toBe(1);

    const again = await oc.prepareAiHistory(settings, null, turns, { compactState: first.newCompactState });
    expect([again.autoCompacted, again.summary, llm.calls]).toEqual([false, first.summary, 1]);
    expect(again.messages.length).toBe(oc.AI_RECENT_VERBATIM_TURNS + 1); // the summary + the turns after it
  });

  it("advances the checkpoint only over the bounded batch that was summarized", async () => {
    const turns = turnsOf(160, 120);
    const first = await oc.compactAiConversation(settings, null, turns, { keepRecent: 4 });
    expect(first.covered_turns).toBe(280);
    expect(first.kept_turns).toBe(40);
    const second = await oc.compactAiConversation(settings, null, turns, { keepRecent: 4, existingState: first.state });
    expect(second.covered_turns).toBe(316);
    expect(second.kept_turns).toBe(4);
  });

  it("a manual compaction keeps the latest turns verbatim and covers the rest", async () => {
    const out = await oc.compactAiConversation(settings, null, turnsOf(5, 2), { keepRecent: 4 });
    expect([out.covered_turns, out.kept_turns]).toEqual([6, 4]);
    expect(out.state.summary).toContain("CHECKPOINT_MARKER_99");
  });

  it("the in-loop compaction shrinks older tool output first, keeping the newest round whole", () => {
    const big = JSON.stringify({ status: "succeeded", device_name: "Mac mini", stdout: "line\n".repeat(1500) });
    const convo: Record<string, unknown>[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "帮我全面检查" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "run_on_device", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: big },
      { role: "assistant", content: "", tool_calls: [{ id: "c2", function: { name: "search_knowledge", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", content: big },
      { role: "assistant", content: "", tool_calls: [{ id: "c3", function: { name: "get_document", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c3", content: JSON.stringify({ content: "最新一轮完整结果" }) },
    ];
    const out = oc.compactLoopMessages(convo, 1500);
    expect(oc.estimateMessagesTokens(out)).toBeLessThan(oc.estimateMessagesTokens(convo));
    expect(String(out.at(-1)!.content)).toContain("最新一轮完整结果");
    expect(wellFormed(out)).toBe(true);
  });

  it("dropping rounds never leaves a tool result without its call, and keeps the user's question", () => {
    const big = "x".repeat(4000);
    const msgs: Record<string, unknown>[] = [{ role: "system", content: "sys" }, { role: "user", content: "go" }];
    for (let i = 0; i < 12; i++) {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, function: { name: "t", arguments: "{}" } }, { id: `d${i}`, function: { name: "t", arguments: "{}" } }] });
      msgs.push({ role: "tool", tool_call_id: `c${i}`, content: big }, { role: "tool", tool_call_id: `d${i}`, content: big });
    }
    for (const budget of [3000, 6000, 9000, 12000]) {
      const out = oc.compactLoopMessages(msgs, budget);
      expect(wellFormed(out), String(budget)).toBe(true); // at 6000 it used to start with an orphaned tool result
      expect(out.some((m) => m.role === "user" && m.content === "go"), String(budget)).toBe(true); // at 3000 the question went
      expect(out.length, String(budget)).toBeGreaterThan(4);
    }
    expect(oc.compactLoopMessages(msgs, 9000).length).toBeGreaterThan(20); // drops what it must, not more
  });
});

describe.skipIf(!TEST_DB)("a 仅查资料 run (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("refuses a device tool the model calls anyway, and answers from memory", async () => {
    const u = await addUser(ctx.db);
    llm.replies.push(
      { choices: [{ message: { content: "", tool_calls: [{ id: "call_bad", type: "function", function: { name: "run_on_device", arguments: '{"device":"mac","action":"shell","command":"rm -rf ~/tmp"}' } }] } }] },
      { choices: [{ message: { content: "当前为仅查资料模式，已基于记忆作答。" } }] },
    );
    const deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    const events: Record<string, unknown>[] = [];
    const gen = orch.runAgentLoop(deps, u, { question: "看看设备", enableDeviceTools: false, deviceId: "ask_only" });
    for (let n = await gen.next(); !n.done; n = await gen.next()) events.push(n.value as Record<string, unknown>);
    const results = events.filter((e) => e.type === "tool_result");
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results[0])).toContain("仅查资料模式");
    expect(await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.userId, u.id))).toEqual([]); // nothing sent anywhere
  });
});
