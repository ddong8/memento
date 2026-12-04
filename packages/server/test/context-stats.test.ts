import { describe, expect, it } from "vitest";

import { buildAiContextStats, estimateMessagesTokens } from "../src/services/orchestrator-context";

// The page's context bar (AiContextBar) reads estimated_tokens, budget_tokens, compacted_turns, has_checkpoint and
// checkpoint_summary. The TS port answered covered_turns/has_summary instead and counted only reply text, so after a
// compaction the bar said "0 compacted" with no summary; and a pasted screenshot's base64 counted as hundreds of
// thousands of tokens (orchestrator_context.build_ai_context_stats / estimate_message_tokens, 2026-12-04).
const turns = [
  { role: "user", content: "first prompt" },
  { role: "assistant", content: "first answer", toolCalls: [{ name: "run_on_device", args: { command: "ls" }, result: { stdout: "a.txt" } }] },
  { role: "user", content: "second prompt" },
  { role: "assistant", content: "second answer" },
];

describe("context stats for the page", () => {
  it("answers in the names the page reads, with what a compaction covered and its summary", () => {
    const s = buildAiContextStats("c1", turns, { covered_turns: 2, summary: "前两轮：列了文件", updated_at: "2026-12-04T00:00:00Z" } as never);
    expect(s).toMatchObject({ total_turns: 4, active_turns: 2, compacted_turns: 2, has_checkpoint: true, checkpoint_summary: "前两轮：列了文件" });
    expect(s.estimated_tokens).toBeGreaterThan(0);
    expect(s.raw_tokens).toBeGreaterThan(s.estimated_tokens - 20);
  });

  it("a page of the latest turns counts the compaction against the whole conversation", () => {
    // 100 turns, 60 compacted, the page holds the last 40 (offset 60): all 40 are active
    const page = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `t${60 + i}` }));
    const s = buildAiContextStats("c1", page, { covered_turns: 60, summary: "摘要" } as never, 60);
    expect([s.total_turns, s.active_turns, s.compacted_turns]).toEqual([100, 40, 60]);
  });

  it("a pasted image counts as an image, and a stored turn's tool calls count", () => {
    const png = `data:image/png;base64,${"A".repeat(400_000)}`;
    expect(estimateMessagesTokens([{ role: "user", content: `看图 ${png}` }])).toBeLessThan(50);
    const withTools = estimateMessagesTokens([turns[1] as never]);
    const without = estimateMessagesTokens([{ role: "assistant", content: "first answer" }]);
    expect(withTools).toBeGreaterThan(without);
  });
});
