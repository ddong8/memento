import { describe, expect, it } from "vitest";
import {
  answeredQuestionEntries,
  deliveredFollowUpEntries,
  deliveredFollowUps,
  type FollowUp,
  formatReplyForCopy,
  nextMessage,
  requeue,
  splitReplyWithFollowUps,
  steerableTaskId,
} from "../src/lib/ask/followups";
import type { Turn } from "../src/lib/ask/turns";

const agentCall = (task_id: string, status: string, binary = "claude") => ({
  name: "run_on_device",
  args: { action: "agent", binary },
  result: { task_id, status, action: "agent" },
});

describe("follow-ups while a reply runs", () => {
  it("steers into the latest running agent task of the last reply", () => {
    const turns: Turn[] = [
      { role: "user", content: "改一下" },
      { role: "assistant", content: "", toolCalls: [agentCall("t1", "succeeded"), agentCall("t2", "running", "codex")] },
    ];
    expect(steerableTaskId(turns)).toBe("t2");
  });

  it("finds nothing to steer: no task yet, a finished one, a shell command, or an older reply", () => {
    expect(steerableTaskId([{ role: "assistant", content: "", toolCalls: [] }])).toBeNull();
    expect(steerableTaskId([{ role: "assistant", content: "", toolCalls: [agentCall("t1", "failed")] }])).toBeNull();
    const shell = { name: "run_on_device", args: { action: "shell", command: "ls" }, result: { task_id: "s1", status: "running", action: "shell" } };
    expect(steerableTaskId([{ role: "assistant", content: "", toolCalls: [shell] }])).toBeNull();
    expect(steerableTaskId([{ role: "assistant", content: "", toolCalls: [agentCall("t1", "running")] }, { role: "user", content: "x" }])).toBeNull();
  });

  it("steers a task that is still queued on the device", () => {
    expect(steerableTaskId([{ role: "assistant", content: "", toolCalls: [agentCall("t1", "queued")] }])).toBe("t1");
  });

  it("sends the queued ones as one message in typed order, skipping delivered ones", () => {
    const items: FollowUp[] = [
      { id: "1", text: "先看 README", at: 1000, status: "queued" },
      { id: "2", text: "已经送到的", at: 2000, status: "sent" },
      { id: "3", text: " 再跑测试 ", at: 3000, status: "queued", images: ["data:image/png;base64,x"] },
    ];
    expect(nextMessage(items, [])).toEqual({ text: "先看 README\n\n再跑测试", images: ["data:image/png;base64,x"] });
    expect(nextMessage([], [])).toEqual({ text: "", images: [] });
  });

  it("merges what the server kept with this page's own, by time, each text once", () => {
    const items: FollowUp[] = [
      { id: "1", text: "页面上排队的", at: 5_000, status: "queued" },
      // kept by the server: it comes back from there, not from the page
      { id: "2", text: "设备说来不及", at: 2_000, status: "queued", held: true },
    ];
    const held = [
      { text: "设备说来不及", at: 2 },
      { text: "关页面前发的", at: 1 },
      { text: "页面上排队的", at: 6 },
    ];
    expect(nextMessage(items, held).text).toBe("关页面前发的\n\n设备说来不及\n\n页面上排队的");
  });

  it("puts a follow-up the agent could not take back into the queue, once", () => {
    const items: FollowUp[] = [
      { id: "1", text: "补一句", at: 1, status: "sent" },
      { id: "2", text: "补一句", at: 2, status: "sent" },
    ];
    const once = requeue(items, "补一句");
    expect(once.map((f) => f.status)).toEqual(["queued", "sent"]);
    expect(once[0].held).toBe(true);
    expect(requeue(once, "补一句").map((f) => f.status)).toEqual(["queued", "queued"]);
    expect(requeue(items, "别的")).toBe(items);
  });
});

describe("deliveredFollowUps", () => {
  it("lists what the agent took, from its steer events, then what's delivered but not reported yet", () => {
    const turn = {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "a", name: "run_on_device", args: {}, result: { task_id: "t1", events: [
          { kind: "text", text: "x" },
          { kind: "steer", text: "也看看 README", status: "sent" },
          { kind: "steer", text: "太晚了", status: "late" },
        ] } },
      ],
    } as unknown as Turn;
    expect(deliveredFollowUps(turn)).toEqual(["也看看 README"]);
    expect(deliveredFollowUps(turn, ["也看看 README", "再跑一下测试"])).toEqual(["也看看 README", "再跑一下测试"]);
    expect(deliveredFollowUps(undefined)).toEqual([]);
  });
});

describe("splitReplyWithFollowUps", () => {
  it("splits historical single-newline [输入] markers chronologically and deduplicates trailing pills", () => {
    const turn = {
      role: "assistant",
      content: [
        "1. 正在跑基准测试。",
        "2. 剩余 172 题预计还需约 75 分钟。",
        "[输入] 没拿全部第一影响我们发文章吗",
        "不影响，整体 Top-1 已领先基线。",
        "[输入] 进度怎么样了",
        "Wave 2 最后一项 PaRoutes n5 (500 题) 已冲刺至 411/500 (82.2%)。",
      ].join("\n"),
      toolCalls: [
        {
          id: "a",
          name: "run_on_device",
          args: {},
          result: {
            task_id: "t1",
            events: [
              { kind: "steer", text: "没拿全部第一影响我们发文章吗", status: "sent", at: "2026-12-06T02:10:00Z" },
              { kind: "steer", text: "进度怎么样了", status: "sent", at: "2026-12-06T02:20:00Z" },
            ],
          },
        },
      ],
    } as unknown as Turn;

    const entries = deliveredFollowUpEntries(turn, deliveredFollowUps(turn));
    const { segments, trailingFollowUps } = splitReplyWithFollowUps(turn.content, entries, answeredQuestionEntries(turn));

    expect(trailingFollowUps).toEqual([]);
    expect(segments).toEqual([
      { kind: "markdown", text: "1. 正在跑基准测试。\n2. 剩余 172 题预计还需约 75 分钟。" },
      { kind: "followup", text: "没拿全部第一影响我们发文章吗", at: "2026-12-06T02:10:00Z", role: "followup" },
      { kind: "markdown", text: "不影响，整体 Top-1 已领先基线。" },
      { kind: "followup", text: "进度怎么样了", at: "2026-12-06T02:20:00Z", role: "followup" },
      { kind: "markdown", text: "Wave 2 最后一项 PaRoutes n5 (500 题) 已冲刺至 411/500 (82.2%)。" },
    ]);
  });

  it("splits same-line glued reply text after a known follow-up", () => {
    const entries = [{ text: "进度怎么样了", at: "2026-12-06T02:20:00Z", role: "followup" as const }];
    const { segments, trailingFollowUps } = splitReplyWithFollowUps(
      "前序总结\n[输入] 进度怎么样了 Wave 2 已冲刺至 411/500。",
      entries,
    );
    expect(trailingFollowUps).toEqual([]);
    expect(segments).toEqual([
      { kind: "markdown", text: "前序总结" },
      { kind: "followup", text: "进度怎么样了", at: "2026-12-06T02:20:00Z", role: "followup" },
      { kind: "markdown", text: "Wave 2 已冲刺至 411/500。" },
    ]);
  });

  it("handles multi-line follow-ups without leaking later lines into markdown", () => {
    const entries = [{ text: "第一行问题\n第二行补充", at: "2026-12-06T02:25:00Z", role: "followup" as const }];
    const content = "前面回答\n\n[输入] 第一行问题\n第二行补充\n\n后续回答";
    const { segments, trailingFollowUps } = splitReplyWithFollowUps(content, entries);
    expect(trailingFollowUps).toEqual([]);
    expect(segments).toEqual([
      { kind: "markdown", text: "前面回答" },
      { kind: "followup", text: "第一行问题\n第二行补充", at: "2026-12-06T02:25:00Z", role: "followup" },
      { kind: "markdown", text: "后续回答" },
    ]);
  });

  it("does not split [输入] markers inside fenced code blocks", () => {
    const content = "示例：\n```text\n[输入] 这只是代码样例\n```\n正文结束";
    const { segments } = splitReplyWithFollowUps(content, []);
    expect(segments).toEqual([{ kind: "markdown", text: content }]);
  });

  it("labels interactive question answers as role=answer and never duplicates them in trailingFollowUps", () => {
    const turn = {
      role: "assistant",
      content: "需要确认是否继续。\n[输入] 允许继续\n已继续执行。",
      toolCalls: [
        {
          id: "a",
          name: "run_on_device",
          args: {},
          result: {
            task_id: "t1",
            events: [
              { kind: "question", id: "q1", status: "answered", answer: "允许继续", at: "2026-12-06T02:30:00Z" },
            ],
          },
        },
      ],
    } as unknown as Turn;
    const { segments, trailingFollowUps } = splitReplyWithFollowUps(
      turn.content,
      deliveredFollowUpEntries(turn, deliveredFollowUps(turn)),
      answeredQuestionEntries(turn),
    );
    expect(trailingFollowUps).toEqual([]);
    expect(segments).toEqual([
      { kind: "markdown", text: "需要确认是否继续。" },
      { kind: "followup", text: "允许继续", at: "2026-12-06T02:30:00Z", role: "answer" },
      { kind: "markdown", text: "已继续执行。" },
    ]);
  });

  it("preserves repeated identical follow-ups with distinct timestamps and cleans unlisted [输入] lines", () => {
    const turn = {
      role: "assistant",
      content: "开始\n[输入] 进度怎么样了\n30%\n[输入] 进度怎么样了\n80%\n[输入] 历史精简事件追问\n完成",
      toolCalls: [
        {
          id: "a",
          name: "run_on_device",
          args: {},
          result: {
            task_id: "t1",
            events: [
              { kind: "steer", text: "进度怎么样了", status: "sent", at: "2026-12-06T02:10:00Z" },
              { kind: "steer", text: "进度怎么样了", status: "sent", at: "2026-12-06T02:20:00Z" },
            ],
          },
        },
      ],
    } as unknown as Turn;
    const entries = deliveredFollowUpEntries(turn, deliveredFollowUps(turn));
    expect(entries).toHaveLength(2);
    const { segments, trailingFollowUps } = splitReplyWithFollowUps(turn.content, entries);
    expect(trailingFollowUps).toEqual([]);
    expect(segments.filter((s) => s.kind === "followup")).toEqual([
      { kind: "followup", text: "进度怎么样了", at: "2026-12-06T02:10:00Z", role: "followup" },
      { kind: "followup", text: "进度怎么样了", at: "2026-12-06T02:20:00Z", role: "followup" },
      { kind: "followup", text: "历史精简事件追问", role: "followup" },
    ]);
  });

  it("formats replies for copy/share without leaking raw [输入]", () => {
    expect(formatReplyForCopy("普通回复内容")).toBe("普通回复内容");
    expect(
      formatReplyForCopy(
        "前半段\n[输入] 进度怎么样了\n后半段",
        [{ text: "进度怎么样了", role: "followup" }],
      ),
    ).toBe("前半段\n\n> 追问：进度怎么样了\n\n后半段");
  });
});
