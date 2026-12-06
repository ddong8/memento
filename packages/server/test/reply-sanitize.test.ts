import { describe, expect, it } from "vitest";

import { parseConversation } from "../src/services/conversation-parser";
import { stripHallucinatedSystemMessages } from "../src/services/reply-sanitize";
import { messagesToTurns } from "../src/services/session-timeline";

describe("stripHallucinatedSystemMessages (server ingest, ask-stream & timeline)", () => {
  it("removes hallucinated user + <SYSTEM_MESSAGE> bleeds from assistant replies while preserving real content", () => {
    const raw = [
      "第 7 镜锁脸完成并落盘（4/10 镜就绪）。",
      "",
      "",
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-12-06T13:50:19Z sender=79bd668f-9a95-4a72-829e-712184af9fe3/task-5585 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 360s",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    expect(stripHallucinatedSystemMessages(raw)).toBe("第 7 镜锁脸完成并落盘（4/10 镜就绪）。");
  });

  it("removes unclosed streaming leaks and direct <SYSTEM_MESSAGE>\\n[Message] blocks", () => {
    const unclosed =
      "进度 60%。\n\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T13:58:42Z content=still streaming";
    expect(stripHallucinatedSystemMessages(unclosed)).toBe("进度 60%。");

    const bare =
      "步骤一完成。\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-10-05T15:00:27Z sender=abc/task-1 content=done\n</SYSTEM_MESSAGE>\n步骤二完成。";
    expect(stripHallucinatedSystemMessages(bare)).toBe("步骤一完成。\n步骤二完成。");
  });

  it("preserves fenced code blocks and ordinary inline prose mentioning <SYSTEM_MESSAGE>", () => {
    const prose = "说明：底层会把通知包装成 `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>`，这里只是解释原理。";
    expect(stripHallucinatedSystemMessages(prose)).toBe(prose);

    const fenced = [
      "示例：",
      "```text",
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-12-06T13:50:19Z content=demo",
      "</SYSTEM_MESSAGE>",
      "```",
    ].join("\n");
    expect(stripHallucinatedSystemMessages(fenced)).toBe(fenced);
  });

  it("sanitizes Antigravity PLANNER_RESPONSE during transcript ingest and session timeline folding", () => {
    const line = JSON.stringify({
      step_index: 5586,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-06T13:43:52Z",
      content:
        "第 7 镜已完成。\n\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T13:50:19Z sender=cid/task-5585 content=leaked\n</SYSTEM_MESSAGE>",
    });

    const parsed = parseConversation(line, "antigravity");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.role).toBe("assistant");
    expect(parsed[0]!.content).toBe("第 7 镜已完成。");

    const turns = messagesToTurns([
      {
        lineNumber: 1,
        role: "assistant",
        messageType: "PLANNER_RESPONSE",
        content:
          "历史已入库回答。\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-10-05T15:00:27Z sender=cid/task-1 content=noise\n</SYSTEM_MESSAGE>",
        metadata: {},
        timestamp: "2026-12-06T13:43:52Z",
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.content).toBe("历史已入库回答。");
  });
});
