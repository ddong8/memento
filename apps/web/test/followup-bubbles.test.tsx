import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueuedFollowUpsTray } from "../src/components/ask/AskInputBanners";
import { AssistantBubble } from "../src/components/ask/bubbles";
import type { FollowUp } from "../src/lib/ask/followups";
import type { Turn } from "../src/lib/ask/turns";
import zhCN from "../src/lib/i18n/zh-CN";

const noop = () => {};

describe("follow-up display in AssistantBubble & QueuedFollowUpsTray", () => {
  it("renders inline follow-ups chronologically with zero raw [输入] markers and zero duplicate bottom pills", () => {
    const turn: Turn = {
      role: "assistant",
      created_at: "2026-12-06T02:35:00Z",
      content: [
        "已启动全量基准测试。",
        "[输入] 没拿全部第一影响我们发文章吗",
        "不影响，整体 Top-1 已明显领先基线。",
        "[输入] 进度怎么样了",
        "Wave 2 最后一项 PaRoutes n5 (500 题) 已冲刺至 411/500 (82.2%)。",
      ].join("\n"),
      toolCalls: [
        {
          id: "c1",
          name: "run_on_device",
          args: { action: "agent", binary: "antigravity" },
          result: {
            task_id: "t1",
            status: "succeeded",
            action: "agent",
            events: [
              { kind: "steer", text: "没拿全部第一影响我们发文章吗", status: "sent", at: "2026-12-06T02:10:00Z" },
              { kind: "steer", text: "进度怎么样了", status: "sent", at: "2026-12-06T02:20:00Z" },
            ],
          },
        },
      ],
    };

    const html = renderToString(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: false,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );

    // No raw [输入] marker leaks into rendered HTML
    expect(html).not.toContain("[输入]");
    // Follow-up appears chronologically right before its answer
    expect(html.indexOf("没拿全部第一影响我们发文章吗")).toBeGreaterThan(html.indexOf("已启动全量基准测试"));
    expect(html.indexOf("没拿全部第一影响我们发文章吗")).toBeLessThan(html.indexOf("整体 Top-1 已明显领先基线"));
    expect(html.indexOf("进度怎么样了")).toBeGreaterThan(html.indexOf("整体 Top-1 已明显领先基线"));
    expect(html.indexOf("进度怎么样了")).toBeLessThan(html.indexOf("Wave 2 最后一项"));
    // Each follow-up appears exactly once (no duplicate bottom pill pile)
    expect(html.split("没拿全部第一影响我们发文章吗").length - 1).toBe(1);
    expect(html.split("进度怎么样了").length - 1).toBe(1);
    expect(html).not.toContain("data-legacy-followups");
  });

  it("shows a calm waiting state for a newly sent follow-up while the reply is still streaming", () => {
    const turn: Turn = {
      role: "assistant",
      content: "正在执行脚本，请稍候。",
      toolCalls: [],
    };
    const html = renderToString(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: true,
        pendingFollowUps: ["顺便看下显存占用"],
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );
    expect(html).toContain("顺便看下显存占用");
    expect(html).toContain("追问 · 等待回应");
    expect(html).toContain('data-followup-bubble="followup"');
  });

  it("groups multiple unanchored legacy follow-ups into one clean summary card", () => {
    const turn: Turn = {
      role: "assistant",
      content: "这是一条没有内联回显标记的历史回答。",
      toolCalls: [
        {
          id: "c1",
          name: "run_on_device",
          args: { action: "agent", binary: "claude" },
          result: {
            task_id: "t2",
            status: "succeeded",
            action: "agent",
            events: [
              { kind: "steer", text: "第一条追问", status: "sent", at: "2026-12-06T02:01:00Z" },
              { kind: "steer", text: "第二条追问", status: "sent", at: "2026-12-06T02:02:00Z" },
              { kind: "steer", text: "第三条追问", status: "sent", at: "2026-12-06T02:03:00Z" },
            ],
          },
        },
      ],
    };
    const html = renderToString(
      createElement(AssistantBubble, {
        index: 1,
        turn,
        isLast: true,
        streaming: false,
        onSourcesClick: noop,
        onSmartCompactAndRetry: noop,
        t: zhCN,
      }),
    );
    expect(html).toContain('data-legacy-followups="true"');
    expect(html).toContain("本轮中途追问");
    expect(html).toContain("3 条");
    expect(html).toContain("第一条追问");
    expect(html).toContain("第三条追问");
  });

  it("renders QueuedFollowUpsTray cleanly without raw unicode close glyphs", () => {
    const items: FollowUp[] = [
      { id: "1", text: "等这轮完帮我跑一下 lint", at: 1000, status: "queued" },
      { id: "2", text: "顺便检查移动端宽度", at: 2000, status: "queued" },
    ];
    const html = renderToString(
      createElement(QueuedFollowUpsTray, {
        items,
        isZh: true,
        onRemove: noop,
      }),
    );
    expect(html).toContain('data-queued-followups-tray="true"');
    expect(html).toContain("待发追问 · 2 条");
    expect(html).toContain("等这轮完帮我跑一下 lint");
    expect(html).toContain("顺便检查移动端宽度");
    expect(html).not.toContain("✕");
  });
});
