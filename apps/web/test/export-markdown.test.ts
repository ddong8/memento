import { describe, expect, it } from "vitest";
import { buildConversationMarkdown } from "@/lib/ask/export-markdown";

describe("buildConversationMarkdown", () => {
  it("formats user turns, assistant thinking, tool calls, and summary cleanly", () => {
    const md = buildConversationMarkdown(
      [
        { role: "user", content: "检查数据库连接池", images: ["/api/media/image/a.png"] },
        {
          role: "assistant",
          content: "已将连接池默认上限调整为 35。",
          model: "claude-opus",
          duration_ms: 4200,
          thinking: "分析多副本连接池上限",
          toolCalls: [
            {
              name: "run_on_device",
              device_name: "dev-mac",
              args: { command: "git status -s" },
              result: { stdout: "M server/server/db/session.py" },
            },
          ],
        },
      ],
      {
        title: "连接池优化",
        executionMode: "claude",
        selectedDevice: "dev-mac",
        exportedAt: "2026-11-20 16:00:00",
      },
    );

    expect(md).toContain("# 连接池优化");
    expect(md).toContain("模式: claude | 设备: dev-mac | 总轮次: 2");
    expect(md).toContain("包含 1 张图片附件");
    expect(md).toContain("AI 执事回复 #1 [claude-opus] (4.2s)");
    expect(md).toContain("分析多副本连接池上限");
    expect(md).toContain("git status -s");
    expect(md).toContain("M server/server/db/session.py");
    expect(md).toContain("已将连接池默认上限调整为 35。");
  });

  it("formats inline [输入] follow-ups as readable blockquotes in exported markdown", () => {
    const md = buildConversationMarkdown(
      [
        { role: "user", content: "跑基准测试" },
        {
          role: "assistant",
          content: "正在运行。\n[输入] 进度怎么样了\n已完成 80%。",
          toolCalls: [
            {
              name: "run_on_device",
              args: { action: "agent", binary: "antigravity" },
              result: {
                events: [{ kind: "steer", text: "进度怎么样了", status: "sent" }],
              },
            },
          ],
        },
      ],
      {
        title: "基准测试",
        executionMode: "antigravity",
        exportedAt: "2026-12-06 12:00:00",
      },
    );
    expect(md).not.toContain("[输入]");
    expect(md).toContain("> 追问：进度怎么样了");
    expect(md).toContain("已完成 80%。");
  });
});
