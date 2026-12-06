import { describe, expect, it } from "vitest";

import { HallucinatedSystemMessageFilter } from "../src/agy-acp-runner/helpers.js";

function feedInChunks(text: string, chunkSize: number): string {
  const filter = new HallucinatedSystemMessageFilter();
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) {
    out += filter.push(text.slice(i, i + chunkSize));
  }
  out += filter.flush();
  return out;
}

describe("HallucinatedSystemMessageFilter (Antigravity ACP streaming)", () => {
  const REAL_LEAK = [
    "1) 刚才顺手排查并修好了并发锁脸冲突，目前第 3 镜正在平稳处理。",
    "2) 预计共约 18–20 分钟全部完成，6 分钟后同步最新完成镜数。",
    "",
    "",
    "user",
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-12-06T13:50:19Z sender=79bd668f-9a95-4a72-829e-712184af9fe3/task-5585 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 360s: .venv/bin/python -u -c \"print('ok')\"",
    "</SYSTEM_MESSAGE>",
    "真人锁脸批量进度同步（21:50，已完成 6/10 镜）：全部平稳推进中。",
  ].join("\n");

  it("strips hallucinated user + <SYSTEM_MESSAGE> blocks across 1-char, 3-char, 17-char, and whole-chunk streaming", () => {
    for (const size of [1, 3, 7, 17, 64, REAL_LEAK.length]) {
      const cleaned = feedInChunks(REAL_LEAK, size);
      expect(cleaned, `chunkSize=${size}`).not.toContain("<SYSTEM_MESSAGE>");
      expect(cleaned, `chunkSize=${size}`).not.toContain("not actually sent by the user");
      expect(cleaned, `chunkSize=${size}`).not.toContain("task-5585");
      expect(cleaned, `chunkSize=${size}`).toContain("目前第 3 镜正在平稳处理");
      expect(cleaned, `chunkSize=${size}`).toContain("真人锁脸批量进度同步（21:50，已完成 6/10 镜）");
    }
  });

  it("strips direct bare <SYSTEM_MESSAGE>\\n[Message] envelopes without preamble", () => {
    const raw = [
      "部署已提交。",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-10-05T15:00:27Z sender=52792607/task-13512 priority=MESSAGE_PRIORITY_HIGH content=Task finished",
      "</SYSTEM_MESSAGE>",
      "下一步开始验收。",
    ].join("\n");
    const cleaned = feedInChunks(raw, 5);
    expect(cleaned).toBe("部署已提交。\n下一步开始验收。");
  });

  it("recovers cleanly on reset() when an unclosed hallucinated block ends a turn before the next wakeup", () => {
    const filter = new HallucinatedSystemMessageFilter();
    const firstTurn =
      "已完成第 4 镜。\n\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T13:58:42Z content=unclosed...";
    const out1 = filter.push(firstTurn) + filter.flush();
    expect(out1.trim()).toBe("已完成第 4 镜。");

    filter.reset();
    const out2 = filter.push("下一轮真实唤醒回复：第 5 镜完成。") + filter.flush();
    expect(out2).toBe("下一轮真实唤醒回复：第 5 镜完成。");
  });

  it("preserves ordinary text starting with user/model/The, inline mentions, and fenced code block examples", () => {
    const safe = [
      "user",
      "1. 用户可以直接执行以下命令",
      "username = 'alice'",
      "The following is a summary of `<SYSTEM_MESSAGE>` handling:",
      "```text",
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-12-06T13:50:19Z sender=demo/task-1 content=example inside fence",
      "</SYSTEM_MESSAGE>",
      "```",
      "结语完成。",
    ].join("\n");

    for (const size of [2, 11, safe.length]) {
      expect(feedInChunks(safe, size), `chunkSize=${size}`).toBe(safe);
    }
  });
});
