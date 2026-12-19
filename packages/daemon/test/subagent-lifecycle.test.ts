import { expect, it } from "vitest";
import { SubagentTracker } from "../src/agy-acp-runner/subagent-tracker.js";
import { childFinalStep, isSubagentLaunch, subagentMessage } from "../src/agy-subagent.js";
import { openBackgroundTasks } from "../src/antigravity.js";

const parent = "11111111-1111-1111-1111-111111111111";
const child = "22222222-2222-2222-2222-222222222222";
const report = (body: string, sender = child) => `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T07:58:35Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`;
const tracker = () => {
  const events: unknown[] = [];
  const t = new SubagentTracker({ cliBrainRoot: ".", emit: e => events.push(e), parentId: () => parent });
  t.registerSubagent(child, { name: "Worker" });
  return { events, t };
};

it.each([
  "Worker C（Desktop + Mobile）全部 4 项任务已完成并通过全量验收，onHttpError",
  "Worker B（Daemon 与 MCP 优化）已全部完成并通过全量验收，extractApiErrorMessage",
  "Worker A（packages/server）全部 3 大改造任务已完整落地并通过全套验证（0 error）",
  "Worker D1 全部 3 项任务已完成并验证通过，0 error",
  "Worker D2 已完成全部 4 项任务并通过验证，0 error",
  "Worker E（Memento Web 测试工程升级）已全部完成，0 error，0 warning",
])("accepts a successful report with error-related terminology: %s", body => {
  const { t, events } = tracker();
  expect(t.completeFromSystemMessage(report(body))).toBe(1);
  expect(events.at(-1)).toMatchObject({ status: "done", id: child });
  expect(t.completeFromSystemMessage(report(body))).toBe(0);
});

it("does not treat a parent id, quoted sender, ordinary progress or background task as completion", () => {
  const { t } = tracker();
  t.registerFromTranscript(parent);
  t.registerSubagent(parent, {});
  expect(t.size).toBe(1);
  expect(isSubagentLaunch("Created At: timestamp\nCompleted At: timestamp\nCreated the following subagent:\n{}", false)).toBe(true);
  expect(isSubagentLaunch('Command output: metadata={"conversationId":"' + parent + '"}', true)).toBe(false);
  for (const msg of [report("Status: FAILED", child + "/task-3"), report("mentions " + child, parent), report("正在处理，0 error"), report("已完成第一步"), report("Completed step 1 of 3"), report("已完成第一步，正在运行测试"), "mentions " + child]) {
    expect(t.completeFromSystemMessage(msg)).toBe(0);
  }
  expect(t.size).toBe(1);
  expect(childFinalStep({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{}] })).toBeUndefined();
  expect(childFinalStep({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE" })).toBe("done");
  const rows = [
    { type: "GENERIC", content: 'Created the following subagent:\n{"conversationId":"' + child + '"}' },
    { type: "SYSTEM_MESSAGE", content: report("Work in progress") },
  ];
  expect(openBackgroundTasks(rows.map(row => JSON.stringify(row)).join("\n"), 0, parent, id => id === child)).toEqual([]);
  expect(openBackgroundTasks(rows.map(row => JSON.stringify(row)).join("\n"), 0)).toEqual([child]);
});

it.each([
  "已完成 1 项，还剩 2 项", "已完成代码修改，下一步跑测试", "Completed 1 of 3 checks",
  "Completed the first task", "已完成第一步，正在运行测试", "已完成代码修改", "已完成\n下一步继续处理",
])("keeps partial reports open in live and replay paths until a reliable terminal signal: %s", progress => {
  const { t, events } = tracker();
  const rows = [
    { type: "GENERIC", content: 'Created the following subagent:\n{"conversationId":"' + child + '"}' },
    { type: "SYSTEM_MESSAGE", content: report(progress) },
  ];
  const jsonl = () => rows.map(row => JSON.stringify(row)).join("\n");
  expect(t.completeFromSystemMessage(report(progress))).toBe(0);
  expect(openBackgroundTasks(jsonl(), 0)).toEqual([child]);
  expect(openBackgroundTasks(jsonl(), 0, parent, () => true)).toEqual([]);
  const failed = report("Status: FAILED");
  expect(t.completeFromSystemMessage(failed)).toBe(1);
  expect(events.at(-1)).toMatchObject({ id: child, status: "failed" });
  rows.push({ type: "SYSTEM_MESSAGE", content: failed });
  expect(openBackgroundTasks(jsonl(), 0)).toEqual([]);
});

it.each([
  "Worker A 已全部完成，单测 44/44 通过",
  "已完成全部任务，0 项未完成，无剩余问题",
  "Completed: 126/126 tests passed, 0 remaining",
  "Worker B 全部完成（12/12 项）",
  "任务已完成，下一步无需处理",
  "已完成全部任务（2026/12/19 验收通过）",
])("accepts completion reports containing full test ratios or negated remaining phrases: %s", body => {
  expect(subagentMessage(report(body))?.status).toBe("done");
});

it.each(["Status: FAILED", "Status: CANCELLED", "Status: TIMEOUT", "Subagent terminated", "任务执行失败"])("honors explicit failure %s", msg => {
  expect(subagentMessage(report(msg))?.status).toBe("failed");
});
