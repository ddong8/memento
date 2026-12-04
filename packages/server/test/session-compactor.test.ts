import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { conversationMessages, documents, machines, tools } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_session_compactor.py: carrying a long agent session on in a new one — payloads
// pruned, a digest that reaches the newest message, Claude Code's own summary (or a carried context) as the base,
// recent turns keeping prompts and final replies, and the continuation built from the session's stored messages,
// only on the user's devices (2026-12-04).
const llm = vi.hoisted(() => ({ providers: false, answer: "### 核心记忆快照\n- ok", prompts: [] as string[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  getAiProviders: () => (llm.providers ? [{ name: "t", baseUrl: "http://x", apiKey: "k", model: "m", timeout: 1 }] : []),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => {
    llm.prompts.push(messages[1]?.content ?? messages[0]!.content);
    return llm.answer;
  }),
}));
const sc = await import("../src/services/session-compactor");
const settings = (await import("../src/config")).loadSettings({ MEMENTO_SECRET_KEY: "k" });

type M = { role: string; content: string; timestamp?: string | null; raw_type?: string; thinking?: string };
const longSession = (n: number): M[] =>
  Array.from({ length: n }, (_, t) => {
    const ts = `2026-10-${String(1 + Math.floor((t * 22) / n)).padStart(2, "0")}T08:00:00+00:00`;
    return [
      { role: "user", content: `USER-${t} ${"需求说明".repeat(60)}`, timestamp: ts },
      { role: "assistant", content: `PROGRESS-${t} ${"进度".repeat(100)}`, timestamp: ts },
      { role: "assistant", content: `REPLY-${t} ${"结论".repeat(300)}`, timestamp: ts },
    ];
  }).flat();
const CC = (body: string) =>
  "<artifact-content-authored-by-others/>\nThe summarized conversation included Artifact content.\n" +
  "This session is being continued from a previous conversation that ran out of context. " +
  "The summary below covers the earlier portion of the conversation.\n\nSummary:\n" +
  `1. Primary Request and Intent:\n   - ${body}\n\n` +
  "If you need specific details from before compaction, read the full transcript at: /x.jsonl\n" +
  "Continue the conversation from where it left off without asking the user any further questions.";

beforeEach(() => {
  llm.providers = false;
  llm.prompts.length = 0;
});

describe("compacting a session", () => {
  it("token estimate counts Chinese per character", () => {
    expect(sc.estimateTokens("Hello world this is a test of token estimation.")).toBeGreaterThan(0);
    const zh = "你好世界，这是一个关于会话记忆压缩的测试。";
    expect(sc.estimateTokens(zh)).toBeGreaterThanOrEqual(zh.length);
  });

  it("prunes images, long tool output and long thinking", () => {
    const pruned = sc.pruneMessagePayloads(
      [
        { role: "user", content: `Please look at this screenshot: data:image/png;base64,${"A".repeat(300)}` },
        { role: "tool", raw_type: "tool_output", content: "Line of output\n".repeat(200) },
        { role: "assistant", content: "I see the file.", thinking: "T".repeat(2000) },
      ] as never,
      200,
    ) as M[];
    expect(pruned[0]!.content).not.toContain("data:image/png;base64");
    expect(pruned[0]!.content).toContain("[图片附件");
    expect(pruned[1]!.content.length).toBeLessThan(400);
    expect(pruned[1]!.content).toContain("长输出截断");
    expect(pruned[2]!.thinking!.length).toBeLessThanOrEqual(1100);
    expect(pruned[2]!.thinking).toContain("思考链已精简");
  });

  it("the sliding window keeps the last turns", () => {
    const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `msg ${i}` }));
    const [older, recent] = sc.splitSlidingWindow(msgs as never, 4) as [M[], M[]];
    expect([older.length, recent.length, recent.at(-1)!.content]).toEqual([12, 8, "msg 19"]);
  });

  it("the digest of a long session reaches the newest message; older turns keep only the user's instructions", () => {
    const digest = sc.buildDigest(longSession(1000) as never);
    expect(digest).toContain("REPLY-999");
    expect(digest).toContain("USER-999");
    expect(digest).toContain("只保留用户指令");
    expect(digest).not.toContain("PROGRESS-500");
    expect(digest).toContain("已省略");
    expect(digest).not.toContain("USER-0 ");
    expect(digest.length).toBeLessThan(24_000 + 8_000 + 200);
    const lines = Object.fromEntries(sc.buildDigest(longSession(3) as never).split("\n").filter((l) => l.includes(": ")).map((l) => [l.split(": ")[1]!.split(" ")[0], l]));
    expect(lines["REPLY-2"]!.length).toBeGreaterThan(lines["PROGRESS-2"]!.length); // final replies keep more
  });

  it("Claude Code's latest summary is the base; a carried context too; a later Claude Code summary wins", () => {
    const [earlier, until, after] = sc.splitAtLatestSummary([
      { role: "user", content: "old ask" },
      { role: "user", content: CC("FIRST-SUMMARY") },
      { role: "assistant", content: "middle" },
      { role: "user", content: CC("LATEST-SUMMARY"), timestamp: "2026-10-23T07:12:07+00:00" },
      { role: "user", content: "new ask" },
      { role: "assistant", content: "new reply" },
    ] as never);
    expect(earlier).toContain("LATEST-SUMMARY");
    expect(earlier.startsWith("1. Primary Request")).toBe(true);
    expect(earlier).not.toContain("If you need specific details");
    expect(until).toBe("10-23 15:12");
    expect((after as M[]).map((m) => m.content)).toEqual(["new ask", "new reply"]);

    const injected = sc.formatInjectedContext("### 核心记忆快照\n- CARRIED-CHECKPOINT", [{ role: "user", content: "继续" }, { role: "assistant", content: "CARRIED-REPLY" }] as never, "aa549791-3f81");
    const [e2, u2, a2] = sc.splitAtLatestSummary([
      { role: "user", content: `${injected}\n\n当前用户指令：\n部署完了吗`, timestamp: "2026-10-24T01:10:00+00:00" },
      { role: "assistant", content: "部署完了" },
    ] as never);
    expect(e2).toContain("CARRIED-CHECKPOINT");
    expect(e2).toContain("CARRIED-REPLY");
    expect(e2).not.toContain("前序会话核心记忆快照");
    expect(e2).not.toContain("执行规则");
    expect(u2).toBe("10-24 09:10");
    expect((a2 as M[]).map((m) => m.content)).toEqual(["部署完了吗", "部署完了"]);

    const [e3, , a3] = sc.splitAtLatestSummary([
      { role: "user", content: "【前序会话核心记忆快照】\n- old\n\n【执行规则】\nx\n\n当前用户指令：\nfirst" },
      { role: "user", content: CC("CC-SUMMARY") },
      { role: "user", content: "next" },
    ] as never);
    expect(e3).toContain("CC-SUMMARY");
    expect((a3 as M[]).map((m) => m.content)).toEqual(["next"]);
    const plain = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
    expect(sc.splitAtLatestSummary(plain as never)).toEqual(["", "", plain]);
  });

  it("recent context keeps prompts and final replies only, with a long reply's start and end", () => {
    const injected = sc.formatInjectedContext("### 核心记忆快照\n- x", [
      { role: "user", content: "完成了吗" },
      { role: "assistant", content: "Next, check the state." },
      { role: "tool", raw_type: "tool_output", content: "2d49f13 ci(deploy) TOOL-OUTPUT" },
      { role: "assistant", content: `全部完成。${"细节".repeat(1000)}FINAL-END` },
      { role: "user", content: "【前序会话核心记忆快照（原会话 ID: aa549791...）】\n### 核心记忆快照\n- 旧\n\n当前用户指令：\n中文回复啊" },
      { role: "assistant", content: "好的。", raw_type: "assistant", timestamp: "2026-10-23T19:45:06+00:00" },
    ] as never);
    expect(injected).toContain("用户: 完成了吗");
    expect(injected).not.toContain("Next, check");
    expect(injected).not.toContain("TOOL-OUTPUT");
    expect(injected).toContain("全部完成。");
    expect(injected).toContain("…[省略");
    expect(injected).toContain("FINAL-END");
    expect(injected).toContain("用户: 中文回复啊");
    expect(injected).not.toContain("- 旧");
    expect(injected).toContain("[10-24 03:45] 助手: 好的。");
    const short = sc.formatInjectedContext("### 核心记忆快照\n- 任务核心目标：修复报错", [{ role: "user", content: "现在状态如何？" }] as never, "01a07ef6-1234");
    expect(short).toContain("前序会话核心记忆快照");
    expect(short).toContain("01a07ef6");
    expect(short).toContain("执行规则");
  });

  it("reasoning rows and tool output aren't dialogue", () => {
    expect(sc.isDialogue({ role: "assistant", raw_type: "reasoning", content: "thinking" } as never)).toBe(false);
    expect(sc.isDialogue({ role: "tool", content: "out" } as never)).toBe(false);
    expect(sc.isDialogue({ role: "assistant", raw_type: "message", content: "reply" } as never)).toBe(true);
  });

  it("without a model the checkpoint is put together from the session; with one the prompt has the earlier summary and the newest turn", async () => {
    const heur = await sc.generateCheckpointSummary(settings, null, null, [
      { role: "user", content: "请帮我修改 server/server/api/ask.py 和 web/src/app/ask/page.tsx 中的会话接续逻辑" },
      { role: "assistant", content: "好的，我已经定位到相关代码并完成了初始调研。" },
      { role: "user", content: "继续，我们需要加上智能记忆压缩功能。" },
    ] as never, "会话压缩研发", "claude_code");
    expect(heur).toContain("核心记忆快照");
    expect(heur).toContain("任务核心目标");
    expect(heur).toMatch(/ask\.py|page\.tsx/);
    expect(await sc.generateCheckpointSummary(settings, null, null, longSession(5) as never)).toContain("USER-4");

    llm.providers = true;
    const out = await sc.generateCheckpointSummary(settings, null, null, longSession(400) as never, "t", "claude_code", "EARLIER-SUMMARY", "10-23 15:12");
    expect(out).toBe("### 核心记忆快照\n- ok");
    const prompt = llm.prompts.at(-1)!;
    expect(prompt).toContain("EARLIER-SUMMARY");
    expect(prompt).toContain("截至 10-23 15:12");
    expect(prompt).toContain("REPLY-399");
    expect(prompt).toContain("以最新进展为准");
  });
});

describe.skipIf(!TEST_DB)("the continuation from a stored session (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let mine: string;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: "dev-cmp", userId: u.id }).returning();
    mine = m!.id;
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const session = async (title: string, rows: [string, string][]) => {
    const sid = crypto.randomUUID();
    const [d] = await ctx.db
      .insert(documents)
      .values({ id: crypto.randomUUID(), toolId: "claude_code", relativePath: `p/${sid}.jsonl`, category: "conversation", contentType: "jsonl", contentHash: "h", fileSizeBytes: 1, metadata: { session_id: sid }, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0, machineId: mine, title })
      .returning();
    for (const [i, [role, content]] of rows.entries()) {
      await ctx.db.insert(conversationMessages).values({ documentId: d!.id, lineNumber: i + 1, messageType: role === "tool" ? "tool_output" : role, role, content, metadata: {} });
    }
    return sid;
  };
  const build = (sid: string, machineIds: string[] | null = [mine]) => sc.buildCompactedContinuation(ctx.db, settings, null, null, sid, "继续", 6, machineIds);

  it("reads the session's dialogue on the user's devices and carries it on", async () => {
    const rows: [string, string][] = [];
    for (let t = 0; t < 10; t++) rows.push(["user", `ask ${t}`], ["assistant", `reply ${t}`], ["tool", `tool out ${t}`]);
    const sid = await session("memento", rows);
    const res = await build(sid);
    expect(res.checkpoint).toContain("核心记忆快照");
    expect(res.injected_context).toContain("reply 9");
    expect(res.injected_context).not.toContain("tool out");
    expect(res.new_prompt_with_context.endsWith("当前用户指令：\n继续")).toBe(true);
    expect((await build(sid, [crypto.randomUUID()])).injected_context).toBe(""); // another user's devices: not found
  });

  it("a few long-running prompts still get a checkpoint; a short session needs none", async () => {
    const rows: [string, string][] = [];
    for (let t = 0; t < 5; t++) {
      rows.push(["user", `运维任务 ${t}`]);
      for (let k = 0; k < 30; k++) rows.push(["assistant", `[Tool: Bash] kubectl get pods ${t}-${k}`], ["assistant", `第 ${t} 轮第 ${k} 步：检查完节点 node-${k}，发现磁盘占用 ${k}0%，继续排查下一个。`]);
      rows.push(["assistant", `任务 ${t} 完成`]);
    }
    const res = await build(await session("ops", rows));
    expect(res.checkpoint).toContain("核心记忆快照");
    expect(res.injected_context).not.toContain("前序会话较短");

    const short = await build(await session("short", [["user", "ask 0"], ["assistant", "reply 0"], ["user", "ask 1"], ["assistant", "reply 1"]]));
    expect(short.checkpoint).toBe("");
    expect(short.injected_context).toContain("前序会话较短");
    expect(short.injected_context).toContain("reply 1");
  });

  it("a session not found gives no context", async () => {
    const res = await build(crypto.randomUUID(), []);
    expect([res.injected_context, res.new_prompt_with_context]).toEqual(["", "继续"]);
  });
});
