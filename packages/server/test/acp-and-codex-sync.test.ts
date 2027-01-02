import { describe, expect, it } from "vitest";

import { jsonSessionMessagesToStore, messagesToStore, parseConversation } from "../src/services/conversation-parser";
import { extractCustomTitle } from "../src/services/ingest-service";
import { messagesToTurns } from "../src/services/session-timeline";

describe("ACP tool conversation parsers & timeline conversion", () => {
  it("parses Cursor transcripts including user_query stripping, assistant text, and tool_use/tool_result", () => {
    const raw = [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>\n分析项目结构\n</user_query>" }] } }),
      JSON.stringify({ role: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { path: "package.json" } }] } }),
      JSON.stringify({ role: "user", message: { content: [{ type: "tool_result", content: '{"name":"demo"}' }] } }),
      JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "这是一个 Node 项目。" }] } }),
    ].join("\n");

    const parsed = parseConversation(raw, "cursor");
    expect(parsed.map((m) => [m.role, m.toolName, m.content])).toEqual([
      ["user", "", "分析项目结构"],
      ["tool", "Read", "[Read]"],
      ["tool", "", '{"name":"demo"}'],
      ["assistant", "", "这是一个 Node 项目。"],
    ]);

    const stored = messagesToStore(raw, "cursor");
    const turns = messagesToTurns(
      stored.map((m, i) => ({ lineNumber: i + 1, role: m.role, messageType: m.messageType, content: m.content, metadata: m.metadata, timestamp: null })),
      "cursor",
    );
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ role: "user", content: "分析项目结构" });
    expect(turns[1]).toMatchObject({ role: "assistant", content: "这是一个 Node 项目。" });
    expect((turns[1]!.toolCalls?.[0] as { binary?: string } | undefined)?.binary).toBe("cursor");
  });

  it("parses Gemini CLI both in $set JSONL delta format and legacy whole JSON format", () => {
    const jsonlRaw = [
      JSON.stringify({ sessionId: "gem-1", startTime: "2026-12-06T00:00:00Z" }),
      JSON.stringify({
        $set: {
          messages: [
            { id: "u1", timestamp: "2026-12-06T00:00:01Z", type: "user", content: [{ text: "<session_context>\nenv\n</session_context>\n修一个 bug" }] },
            {
              id: "g1",
              timestamp: "2026-12-06T00:00:05Z",
              type: "gemini",
              thoughts: [{ subject: "排查", description: "先检查日志" }],
              toolCalls: [{ name: "read_file", args: { path: "a.ts" }, status: "success", resultDisplay: "ok" }],
              content: "已修复该 bug。",
            },
          ],
        },
      }),
    ].join("\n");

    const parsed = parseConversation(jsonlRaw, "gemini");
    expect(parsed.map((m) => m.role)).toEqual(["user", "tool", "tool", "assistant"]);
    expect(parsed[0]!.content).toBe("修一个 bug");
    expect(parsed[3]!.thinking).toContain("先检查日志");
    expect(parsed[3]!.content).toBe("已修复该 bug。");

    const wholeJson = JSON.stringify({
      sessionId: "gem-2",
      lastUpdated: "2026-12-06T00:02:00Z",
      messages: [
        { type: "user", content: "你好 Gemini", timestamp: "2026-12-06T00:02:00Z" },
        { type: "gemini", content: "你好！", timestamp: "2026-12-06T00:02:02Z" },
      ],
    });
    const storedJson = jsonSessionMessagesToStore(wholeJson, "gemini");
    expect(storedJson.map((m) => [m.role, m.content])).toEqual([
      ["user", "你好 Gemini"],
      ["assistant", "你好！"],
    ]);

    // $push JSONL delta format (single message object + $each array + $set.lastUpdated)
    const pushRaw = [
      JSON.stringify({ sessionId: "gem-3", startTime: "2026-12-06T00:05:00Z" }),
      JSON.stringify({
        $set: { lastUpdated: "2026-12-06T00:05:10Z" },
        $push: { messages: { type: "user", content: "第一句增量" } },
      }),
      JSON.stringify({
        $push: {
          messages: {
            $each: [
              { type: "gemini", content: "第一句回复", timestamp: "2026-12-06T00:05:12Z" },
              { type: "user", content: "第二句追问", timestamp: "2026-12-06T00:05:20Z" },
            ],
          },
        },
      }),
    ].join("\n");
    const pushParsed = parseConversation(pushRaw, "gemini");
    expect(pushParsed.map((m) => [m.role, m.content, m.timestamp])).toEqual([
      ["user", "第一句增量", "2026-12-06T00:05:10Z"],
      ["assistant", "第一句回复", "2026-12-06T00:05:12Z"],
      ["user", "第二句追问", "2026-12-06T00:05:20Z"],
    ]);
  });

  it("extractCustomTitle prefers the latest explicit rename while keeping first auto Memento title", () => {
    const autoOnly = [
      JSON.stringify({ type: "custom-title", customTitle: "Memento: 初始标题", sessionId: "s-1" }),
      JSON.stringify({ type: "custom-title", customTitle: "Memento: 后续追问", sessionId: "s-1" }),
    ].join("\n");
    expect(extractCustomTitle(autoOnly, "s-1")).toBe("初始标题");

    const renamed = [
      autoOnly,
      JSON.stringify({ type: "custom-title", customTitle: "第一次改名", sessionId: "s-1" }),
      JSON.stringify({ type: "custom-title", customTitle: "最终重命名标题", sessionId: "s-1" }),
    ].join("\n");
    expect(extractCustomTitle(renamed, "s-1")).toBe("最终重命名标题");
  });

  it("parses GitHub Copilot CLI events.jsonl with tool calls and deduplicated task_complete summary", () => {
    const raw = [
      JSON.stringify({ type: "session.start", timestamp: "2026-12-06T00:00:00Z", data: { sessionId: "cop-1", cwd: "/repo" } }),
      JSON.stringify({ type: "user.message", timestamp: "2026-12-06T00:00:01Z", data: { content: "跑一下测试" } }),
      JSON.stringify({ type: "tool.execution_start", timestamp: "2026-12-06T00:00:02Z", data: { toolName: "bash", arguments: { command: "npm test" } } }),
      JSON.stringify({ type: "tool.execution_complete", timestamp: "2026-12-06T00:00:04Z", data: { toolName: "bash", success: true, result: { content: "10 passed" } } }),
      JSON.stringify({ type: "assistant.message", timestamp: "2026-12-06T00:00:05Z", data: { content: "全部 10 个测试已通过。" } }),
      JSON.stringify({ type: "session.task_complete", timestamp: "2026-12-06T00:00:06Z", data: { summary: "全部 10 个测试已通过。" } }),
    ].join("\n");

    const parsed = parseConversation(raw, "copilot");
    expect(parsed.map((m) => [m.role, m.toolName, m.content])).toEqual([
      ["user", "", "跑一下测试"],
      ["tool", "bash", "[bash]"],
      ["tool", "bash", "10 passed"],
      ["assistant", "", "全部 10 个测试已通过。"],
    ]);
  });

  it("parses OpenCode, Kiro & Alma normalized JSONL and preserves execution_mode on timeline turns", () => {
    const raw = [
      JSON.stringify({ type: "user", role: "user", content: "检查 CI", timestamp: "2026-12-06T00:00:01Z" }),
      JSON.stringify({ type: "reasoning", role: "assistant", content: "[AI 思考过程]", thinking: "先看 workflow", timestamp: "2026-12-06T00:00:02Z" }),
      JSON.stringify({ type: "tool_call", role: "tool", tool_name: "read", tool_input: ".github/workflows/ci.yml", status: "succeeded", timestamp: "2026-12-06T00:00:03Z" }),
      JSON.stringify({ type: "assistant", role: "assistant", content: "CI 配置正常。", timestamp: "2026-12-06T00:00:04Z" }),
    ].join("\n");

    for (const toolId of ["opencode", "kiro", "alma"] as const) {
      const stored = messagesToStore(raw, toolId);
      const turns = messagesToTurns(
        stored.map((m, i) => ({
          lineNumber: i + 1,
          role: m.role,
          messageType: m.messageType,
          content: m.content,
          metadata: m.metadata,
          timestamp: m.timestamp?.toISOString() ?? null,
        })),
        toolId,
      );
      expect(turns).toHaveLength(2);
      expect(turns[0]).toMatchObject({ role: "user", content: "检查 CI" });
      expect(turns[1]).toMatchObject({ role: "assistant", content: "CI 配置正常。" });
      expect((turns[1]!.toolCalls?.[0] as { binary?: string } | undefined)?.binary).toBe(toolId);
      expect(turns[1]!.thinking).toContain("先看 workflow");
    }
  });

  it("keeps a prompt Alma wrote itself out of the user's turns", () => {
    const raw = [
      JSON.stringify({ type: "system", role: "system", content: "定时任务的提示词", timestamp: "2026-12-30T00:00:01Z" }),
      JSON.stringify({ type: "assistant", role: "assistant", content: "今天没有新邮件。", timestamp: "2026-12-30T00:00:02Z" }),
      JSON.stringify({ type: "user", role: "user", content: "明天也看一下", timestamp: "2026-12-30T00:00:03Z" }),
    ].join("\n");
    const stored = messagesToStore(raw, "alma");
    expect(stored.map((m) => [m.role, m.messageType])).toEqual([["system", "system"], ["assistant", "assistant"], ["user", "user"]]);
    const turns = messagesToTurns(
      stored.map((m, i) => ({
        lineNumber: i + 1, role: m.role, messageType: m.messageType, content: m.content, metadata: m.metadata,
        timestamp: m.timestamp?.toISOString() ?? null,
      })),
      "alma",
    );
    expect(turns.map((t) => [t.role, t.content])).toEqual([["assistant", "今天没有新邮件。"], ["user", "明天也看一下"]]);
  });
});
