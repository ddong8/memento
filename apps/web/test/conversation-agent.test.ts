import { describe, expect, it } from "vitest";
import { resolveConversationAgent, safeParseConversationTime } from "../src/components/ask/HistoryDrawer";
import { AGENT_TOOL_ID } from "../src/lib/ask/cascade";
import type { AskConversationSummary } from "../src/lib/api-client";

describe("resolveConversationAgent", () => {
  it("resolves claude agent correctly", () => {
    const c1: AskConversationSummary = {
      id: "1",
      title: "优化搜索功能",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 5,
      config: { executionMode: "claude" },
    };
    expect(resolveConversationAgent(c1)).toEqual({
      id: "claude_code",
      name: "Claude Code",
      brandId: "claude_code",
    });

    const c2: AskConversationSummary = {
      id: "2",
      title: "写点代码",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 3,
      config: { model: "claude-3-7-sonnet" },
    };
    expect(resolveConversationAgent(c2).id).toBe("claude_code");
  });

  it("resolves antigravity agent correctly even when using a claude model or claude title", () => {
    const c: AskConversationSummary = {
      id: "3",
      title: "深度思考问题",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 10,
      config: { executionMode: "antigravity" },
    };
    expect(resolveConversationAgent(c)).toEqual({
      id: "antigravity",
      name: "Google Antigravity",
      brandId: "antigravity",
    });

    const cAgyWithClaudeModel: AskConversationSummary = {
      id: "3b",
      title: "修复 claude-code 配置问题",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 4,
      config: { execution_mode: "antigravity", model: "claude-opus-4-6-thinking" },
    };
    expect(resolveConversationAgent(cAgyWithClaudeModel)).toEqual({
      id: "antigravity",
      name: "Google Antigravity",
      brandId: "antigravity",
    });
  });

  it("resolves explicit ai orchestration mode when no CLI agent is inferred", () => {
    const cAi: AskConversationSummary = {
      id: "7",
      title: "新对话",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 0,
      config: { executionMode: "ai" },
    };
    expect(resolveConversationAgent(cAi)).toEqual({
      id: "ai",
      name: "AI 编排",
    });
  });

  it("resolves codex and workbuddy correctly", () => {
    const cCodex: AskConversationSummary = {
      id: "4",
      title: "Codex 任务",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 2,
      config: { execution_mode: "codex" },
    };
    expect(resolveConversationAgent(cCodex).id).toBe("codex");

    const cWorkbuddy: AskConversationSummary = {
      id: "5",
      title: "WorkBuddy 任务",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 8,
      config: { executionMode: "workbuddy" },
    };
    expect(resolveConversationAgent(cWorkbuddy).id).toBe("workbuddy");
  });

  it("resolves all built-in ACP agents and maps AGENT_TOOL_ID for session cascade queries", () => {
    const cases: [string, string, string?][] = [
      ["cursor", "cursor", "cursor"],
      ["gemini", "gemini", undefined],
      ["opencode", "opencode", undefined],
      ["kiro", "kiro", undefined],
      ["copilot", "copilot", undefined],
    ];
    for (const [mode, expectedId, expectedBrand] of cases) {
      const resolved = resolveConversationAgent({
        id: `acp-${mode}`,
        title: "ACP 测试",
        created_at: null,
        updated_at: null,
        device_id: null,
        message_count: 1,
        config: { execution_mode: mode },
      });
      expect(resolved.id).toBe(expectedId);
      expect(resolved.brandId).toBe(expectedBrand);
      expect(AGENT_TOOL_ID[mode as keyof typeof AGENT_TOOL_ID]).toBe(expectedId);
    }
  });

  it("falls back to claude_code as default", () => {
    const cDefault: AskConversationSummary = {
      id: "6",
      title: "常规任务",
      created_at: null,
      updated_at: null,
      device_id: null,
      message_count: 1,
    };
    expect(resolveConversationAgent(cDefault).id).toBe("claude_code");
  });
});

describe("safeParseConversationTime", () => {
  it("handles null and undefined gracefully", () => {
    expect(safeParseConversationTime(null)).toBe(0);
    expect(safeParseConversationTime(undefined)).toBe(0);
    expect(safeParseConversationTime("")).toBe(0);
  });

  it("handles space-separated datetime without throwing NaN in WebKit", () => {
    const t = safeParseConversationTime("2026-10-30 07:50:00");
    expect(t).toBeGreaterThan(0);
    expect(Number.isNaN(t)).toBe(false);
  });

  it("handles standard ISO strings with timezone offsets", () => {
    const t = safeParseConversationTime("2026-10-30T07:50:00+08:00");
    expect(t).toBeGreaterThan(0);
  });
});
