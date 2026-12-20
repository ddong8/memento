import { describe, expect, it } from "vitest";

import { dropCopiesOfRun, foldExchange, mergeSession, normalizeTimeline, type RawMessageRow, type TimelineTurn } from "../src/services/session-timeline";

// Ported from server/tests/test_session_timeline.py (the Python server's, removed in the TS migration 05e94ed6):
// a conversation continuing an agent session, kept in step with the session. The TS port had lost the
// "by time" part, and nothing caught it (2026-12-03).
const T0 = Date.parse("2026-11-16T00:00:00Z");
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

function mementoRun(question: string, asked: number, answered: number, answer = "答"): TimelineTurn[] {
  return [
    { role: "user", content: question, created_at: iso(asked) },
    { role: "assistant", content: answer, created_at: iso(answered), started_at: iso(asked), execution_mode: "antigravity" },
  ];
}

/** A session's messages: each exchange a question, a tool call with its output, and the answer. */
function session(exchanges: [string, number, string][], startLine = 0): RawMessageRow[] {
  const msgs: RawMessageRow[] = [];
  let line = startLine;
  for (const [question, when, answer] of exchanges) {
    msgs.push(
      { lineNumber: line, role: "user", messageType: "user", content: question, metadata: {}, timestamp: iso(when) },
      { lineNumber: line + 1, role: "assistant", messageType: "assistant", content: "", metadata: { tool_name: "run_command", tool_input: "{'CommandLine': '\"ls\"'}" }, timestamp: iso(when + 0.1) },
      { lineNumber: line + 2, role: "tool", messageType: "tool_result", content: "Created At: x\nCommand exited with code 0.\nCommand output:\nfile.txt", metadata: {}, timestamp: iso(when + 0.2) },
      { lineNumber: line + 3, role: "assistant", messageType: "assistant", content: answer, metadata: {}, timestamp: iso(when + 0.5) },
    );
    line += 4;
  }
  return msgs;
}

/** What syncConversation does with what it read. */
function sync(existing: TimelineTurn[], msgs: RawMessageRow[], origin = "antigravity") {
  const merged = mergeSession(existing, foldExchange(msgs, origin));
  const norm = normalizeTimeline(merged.turns);
  return { turns: norm.turns, changed: merged.changed || norm.changed };
}

const users = (turns: TimelineTurn[]) => turns.filter((t) => t.role === "user").map((t) => t.content);

describe("session turns (ported)", () => {
  it("what Claude Code wrote under the user role is not a question", () => {
    const msgs: RawMessageRow[] = [
      { lineNumber: 0, role: "user", messageType: "user", content: "This session is being continued from a previous conversation that ran out of context.", metadata: {}, timestamp: iso(0) },
      ...session([["在终端里问的", 5, "答了"]], 2),
    ];
    const { turns, changed } = sync([], msgs, "claude_code");
    expect(changed).toBe(true);
    expect(users(turns)).toEqual(["在终端里问的"]);
  });

  it("an answer written as many messages is one answer, its commands as steps", () => {
    const msgs: RawMessageRow[] = [
      { lineNumber: 0, role: "user", messageType: "user", content: "看看集群", metadata: {}, timestamp: iso(0) },
      { lineNumber: 1, role: "assistant", messageType: "assistant", content: "先看节点。", metadata: {}, timestamp: iso(0.1) },
      { lineNumber: 2, role: "assistant", messageType: "assistant", content: "", metadata: { tool_name: "run_command", tool_input: "{'CommandLine': '\"kubectl get nodes\"'}" }, timestamp: iso(0.2) },
      { lineNumber: 3, role: "tool", messageType: "tool_result", content: "Command exited with code 0.\nCommand output:\nnode1 Ready", metadata: {}, timestamp: iso(0.3) },
      { lineNumber: 4, role: "assistant", messageType: "assistant", content: "", metadata: { tool_name: "run_command", tool_input: "{'CommandLine': '\"kubectl get pods\"'}" }, timestamp: iso(0.4) },
      { lineNumber: 5, role: "tool", messageType: "tool_result", content: "Command exited with code 1.\nCommand output:\nerror", metadata: {}, timestamp: iso(0.5) },
      { lineNumber: 6, role: "assistant", messageType: "assistant", content: "节点正常，有一个 pod 异常。", metadata: { thinking: "想一想" }, timestamp: iso(0.9) },
    ];
    const { turns, changed } = sync([], msgs);
    expect(changed).toBe(true);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    const answer = turns[1]!;
    expect(answer.content).toBe("先看节点。\n\n节点正常，有一个 pod 异常。");
    expect(answer.thinking).toBe("想一想");
    const card = answer.toolCalls![0] as { name: string; binary: string; args: { prompt: string }; result: { events: { detail: string; status: string; output?: string }[] } };
    expect([card.name, card.binary, card.args.prompt]).toEqual(["run_on_device", "agy", "看看集群"]);
    expect(card.result.events.map((e) => [e.detail, e.status])).toEqual([
      ["kubectl get nodes", "done"],
      ["kubectl get pods", "failed"],
    ]);
    expect(card.result.events[0]!.output).toBe("node1 Ready");
    // Read again with nothing new: the same turns, not merged twice
    const again = sync(turns, msgs);
    expect(again.changed).toBe(false);
    expect(again.turns).toEqual(turns);
  });
});

describe("merging a session into the conversation (ported)", () => {
  it("exchanges in the app go in between memento's runs by time", () => {
    // Memento asked at 0 and 30; the app asked at 10 and 40
    const turns = [...mementoRun("第一问", 0, 1), ...mementoRun("第三问", 30, 31)];
    const msgs = session([
      ["第一问", 0.05, "答一"],
      ["第二问", 10, "答二"],
      ["第三问", 30.05, "答三"],
      ["第四问", 40, "答四"],
    ]);
    const { turns: out, changed } = sync(turns, msgs);
    expect(changed).toBe(true);
    expect(users(out)).toEqual(["第一问", "第二问", "第三问", "第四问"]);
  });

  it("a device clock a few minutes off still knows memento's question", () => {
    const turns = mementoRun("部署一下", 0, 1);
    const { turns: out } = sync(turns, session([["部署一下", 4, "好了"]]));
    expect(users(out)).toEqual(["部署一下"]);
  });

  it("turns copied from the session before are not copied again", () => {
    const copied = foldExchange(session([["早先的问题", -60, "早先的回答"]]), "antigravity");
    const { turns: out, changed } = sync(copied, session([["早先的问题", -60, "早先的回答"]]));
    expect(changed).toBe(false);
    expect(out).toEqual(copied);
  });

  it("a run saved after its copy was merged replaces the copy; another question, or the same long after, stays", () => {
    const { turns: merged } = sync([], session([["修一下", 5, "修好了"]]));
    expect(dropCopiesOfRun(merged, "修一下", "修好了", Date.parse(iso(5)))).toHaveLength(0);
    expect(dropCopiesOfRun(merged, "别的", "修好了", Date.parse(iso(5)))).toEqual(merged);
    expect(dropCopiesOfRun(merged, "修一下", "修好了", Date.parse(iso(120)))).toEqual(merged);
  });
});

describe("tool inputs (ported tool_detail)", () => {
  it("antigravity's Python-literal and JSON inputs name what they work on", async () => {
    const { parsePyDict } = await import("../src/services/session-timeline");
    expect(parsePyDict(`{'CommandLine': '"git status"', 'Cwd': '"/x"'}`)).toEqual({ CommandLine: "git status", Cwd: "/x" });
    expect(parsePyDict(`{'AbsolutePath': '"C:\\\\\\\\work\\\\\\\\a.py"', 'StartLine': 3, 'SafeToAutoRun': True}`)).toEqual({ AbsolutePath: "C:\\work\\a.py", StartLine: 3, SafeToAutoRun: true });
    expect(parsePyDict("not a dict")).toBeNull();
    expect(parsePyDict("{'a': }")).toBeNull();
  });
});

describe("older turns stored cut down (turn-slim)", () => {
  it("cuts old steps like the page shows them, keeps the latest turns whole, and a second sync writes nothing", async () => {
    const { slimOlderTurnsForStorage } = await import("../src/services/turn-slim");
    // 50 exchanges, each answer with 70 commands and long outputs
    const msgs: RawMessageRow[] = [];
    let line = 0;
    for (let q = 0; q < 50; q++) {
      msgs.push({ lineNumber: line++, role: "user", messageType: "user", content: `问题 ${q}`, metadata: {}, timestamp: iso(q * 10) });
      for (let k = 0; k < 70; k++) {
        msgs.push({ lineNumber: line++, role: "assistant", messageType: "assistant", content: "", metadata: { tool_name: "run_command", tool_input: `{"command": "step ${k}"}` }, timestamp: iso(q * 10 + 1) });
        msgs.push({ lineNumber: line++, role: "tool", messageType: "tool_result", content: `Command exited with code 0.\nCommand output:\n${"x".repeat(3000)}`, metadata: {}, timestamp: iso(q * 10 + 1) });
      }
      msgs.push({ lineNumber: line++, role: "assistant", messageType: "assistant", content: `回答 ${q}`, metadata: {}, timestamp: iso(q * 10 + 2) });
    }
    const first = sync([], msgs, "claude_code");
    const stored = slimOlderTurnsForStorage(first.turns);
    expect(stored.changed).toBe(true);
    const size = (v: unknown) => JSON.stringify(v).length;
    expect(size(stored.turns.slice(0, -40))).toBeLessThan(size(first.turns.slice(0, -40)) / 4);
    // The latest 40 turns are as they were; an old one is cut to 60 steps of 600 characters, its count kept
    expect(stored.turns.slice(-40)).toEqual(first.turns.slice(-40));
    const old = stored.turns.find((t) => t.role === "assistant" && Array.isArray(t.toolCalls))!;
    const events = (old.toolCalls![0] as { result: { events: { output?: string }[] } }).result.events;
    expect(events.length).toBeLessThanOrEqual(60);
    expect(events.every((e) => (e.output ?? "").length <= 600)).toBe(true);
    expect(old.steps_total).toBe(70);

    // Synced again with the same session: the full copies don't look "better" than the stored ones
    const merged = mergeSession(stored.turns, foldExchange(msgs, "claude_code"));
    const norm = normalizeTimeline(merged.turns);
    const again = slimOlderTurnsForStorage(norm.turns);
    expect(merged.changed || norm.changed || again.changed).toBe(false);
  });
});

describe("timeline chronological ordering & wrapper dedup (2026-12-20)", () => {
  it("deduplicates image-prefixed session copy against Memento run turn when task_id lives only on assistant turn", () => {
    const imgHeader =
      "【用户上传了图片 #1】\n本地文件路径: /tmp/memento_images/9ab1175c/image_1.webp\n提示: 你可以使用视觉/文件查看工具（如 Read / view_file）直接读取该文件进行图像分析。";
    const question = "这个怎么有两条线啊，还有我发现长任务执行到3个小时左右时会中断";
    // Stored state reproducing 9ab1175c turns 84/85/86 (3.7s apart, task_id only on assistant turn)
    const stored: TimelineTurn[] = [
      {
        role: "user",
        content: question,
        created_at: "2026-12-20T04:31:14.332Z",
        images: ["/api/media/images/ab/test.webp"],
      },
      {
        role: "assistant",
        content: "两个问题的根因已全部查清并完成根治改造。",
        created_at: "2026-12-20T05:16:45.919Z",
        started_at: "2026-12-20T04:31:14.332Z",
        task_id: "47a1d336-b92e-4103-b87f-ddfb09efe834",
      },
      {
        role: "user",
        content: `${imgHeader}\n\n${question}`,
        created_at: "2026-12-20T04:31:18.000Z",
        line_number: 999,
      },
    ];
    const norm = normalizeTimeline(stored);
    expect(norm.changed).toBe(true);
    expect(norm.turns).toHaveLength(2);
    expect(norm.turns[0]).toMatchObject({
      role: "user",
      content: question,
      line_number: 999,
      images: ["/api/media/images/ab/test.webp"],
    });
    expect(norm.turns[1]).toMatchObject({
      role: "assistant",
      task_id: "47a1d336-b92e-4103-b87f-ddfb09efe834",
    });
    expect(normalizeTimeline(norm.turns).changed).toBe(false);
  });

  it("keeps distinct repeated short prompts separated when both have different substantive replies >30s apart", () => {
    const turns: TimelineTurn[] = [
      { role: "user", content: "继续", created_at: "2026-12-20T01:00:00Z" },
      { role: "assistant", content: "已完成模块 A 的全部改造与验证。", created_at: "2026-12-20T01:01:00Z", task_id: "task-a" },
      { role: "user", content: "继续", created_at: "2026-12-20T01:03:00Z", line_number: 50 },
      { role: "assistant", content: "已完成模块 B 的接口重构与压测。", created_at: "2026-12-20T01:04:00Z", line_number: 51 },
    ];
    const norm = normalizeTimeline(turns);
    expect(norm.turns.filter((t) => t.role === "user")).toHaveLength(2);
    expect(norm.turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("orders mid-turn steering and late-finishing assistant replies strictly chronologically and idempotently", () => {
    const turns: TimelineTurn[] = [
      { role: "user", content: "你帮我做吧", created_at: "2026-12-20T02:30:54Z" },
      {
        role: "assistant",
        content: "三端清理与长期维护已全部做完。",
        started_at: "2026-12-20T02:30:54Z",
        created_at: "2026-12-20T02:51:28Z",
        task_id: "task-long",
      },
      { role: "user", content: "卡住了吗", created_at: "2026-12-20T02:46:19Z", line_number: 129 },
      {
        role: "assistant",
        content: "没卡住，正在释放 NAS 空间。",
        started_at: "2026-12-20T02:46:19Z",
        created_at: "2026-12-20T02:46:35Z",
        line_number: 130,
      },
    ];
    const norm = normalizeTimeline(turns);
    expect(norm.changed).toBe(true);
    expect(norm.turns.map((t) => [t.role, t.created_at])).toEqual([
      ["user", "2026-12-20T02:30:54Z"],
      ["user", "2026-12-20T02:46:19Z"],
      ["assistant", "2026-12-20T02:46:35Z"],
      ["assistant", "2026-12-20T02:51:28Z"],
    ]);
    expect(normalizeTimeline(norm.turns).changed).toBe(false);
  });

  it("heals hung Memento run timestamps from matching earlier session replies and folds late duplicate replies", () => {
    const existing: TimelineTurn[] = [
      { role: "user", content: "帮我看看提交", created_at: "2026-12-19T14:10:43Z" },
      {
        role: "assistant",
        content: "结论先行：最近的 7 个提交中有 2 处回归需要处理。",
        started_at: "2026-12-19T14:10:43Z",
        created_at: "2026-12-19T16:24:07Z",
        line_number: 400,
        task_id: "task-hung",
      },
      { role: "user", content: "全部修复吧", created_at: "2026-12-19T14:19:24Z", line_number: 489 },
      {
        role: "assistant",
        content: "已完成全部代码修复并推送。",
        started_at: "2026-12-19T14:19:24Z",
        created_at: "2026-12-19T14:56:42Z",
        line_number: 490,
      },
    ];
    const incoming: TimelineTurn[] = [
      { role: "user", content: "帮我看看提交", created_at: "2026-12-19T14:10:47Z", line_number: 399 },
      {
        role: "assistant",
        content: "结论先行：最近的 7 个提交中有 2 处回归需要处理。",
        started_at: "2026-12-19T14:10:47Z",
        created_at: "2026-12-19T14:18:10Z",
        line_number: 400,
      },
    ];
    const merged = mergeSession(existing, incoming);
    const norm = normalizeTimeline(merged.turns);
    expect(norm.turns.map((t) => [t.role, t.created_at])).toEqual([
      ["user", "2026-12-19T14:10:43Z"],
      ["assistant", "2026-12-19T14:18:10Z"],
      ["user", "2026-12-19T14:19:24Z"],
      ["assistant", "2026-12-19T14:56:42Z"],
    ]);

    // Late duplicate hung run reply across an intervening user question folds into the earlier session reply
    const dupLate: TimelineTurn[] = [
      { role: "user", content: "还在跑吗", created_at: "2026-12-19T16:39:54Z" },
      {
        role: "assistant",
        content: "刚才收到本地服务重启通知，已自动重新拉起全部后台 Worker。",
        started_at: "2026-12-19T16:39:54Z",
        created_at: "2026-12-19T17:35:57Z",
        task_id: "task-hung-2",
      },
      { role: "user", content: "怎么任务中断了啊", created_at: "2026-12-19T16:40:12Z", line_number: 768 },
      {
        role: "assistant",
        content: "刚才收到本地服务重启通知，已自动重新拉起全部后台 Worker。",
        started_at: "2026-12-19T16:40:12Z",
        created_at: "2026-12-19T16:40:18Z",
        line_number: 769,
      },
    ];
    const folded = normalizeTimeline(dupLate);
    expect(folded.turns.map((t) => [t.role, t.created_at])).toEqual([
      ["user", "2026-12-19T16:39:54Z"],
      ["user", "2026-12-19T16:40:12Z"],
      ["assistant", "2026-12-19T16:40:18Z"],
    ]);
    expect(folded.turns[2]!.task_id).toBe("task-hung-2");
    expect(folded.turns[2]!.line_number).toBe(769);
  });

  it("sorts multiple assistant turns within the same group chronologically and guards line_number reuse across compaction", () => {
    const multiReply: TimelineTurn[] = [
      { role: "user", content: "优化移动端体验", created_at: "2026-12-19T14:27:00Z", line_number: 10 },
      { role: "assistant", content: "全部改造已完成并验收通过。", created_at: "2026-12-19T22:08:00Z", line_number: 1493 },
      { role: "assistant", content: "超过超时时间仍未收到设备回报，已由服务端结束", created_at: "2026-12-19T17:29:00Z", task_id: "task-timeout" },
    ];
    const sorted = normalizeTimeline(multiReply);
    expect(sorted.turns.map((t) => t.created_at)).toEqual([
      "2026-12-19T14:27:00Z",
      "2026-12-19T17:29:00Z",
      "2026-12-19T22:08:00Z",
    ]);

    // Line number 2 reused 5 hours later after compaction must NOT overwrite old turn's timestamps
    const preCompact: TimelineTurn[] = [
      { role: "user", content: "检查项目基线", created_at: "2026-12-19T01:47:33Z" },
      {
        role: "assistant",
        content: "已完成蓝图和仓库基线核查。",
        started_at: "2026-12-19T01:47:33Z",
        created_at: "2026-12-19T01:52:00Z",
        line_number: 2,
        task_id: "task-old",
      },
    ];
    const postCompactIncoming: TimelineTurn[] = [
      { role: "user", content: "全部优化吧", created_at: "2026-12-19T06:53:00Z", line_number: 1 },
      {
        role: "assistant",
        content: "已启动全部 7 项深度优化改造并持续推进验证。",
        started_at: "2026-12-19T06:53:00Z",
        created_at: "2026-12-19T07:10:31Z",
        line_number: 2,
      },
    ];
    const merged = mergeSession(preCompact, postCompactIncoming);
    const norm = normalizeTimeline(merged.turns);
    expect(norm.turns).toHaveLength(4);
    expect(norm.turns.map((t) => [t.role, t.created_at])).toEqual([
      ["user", "2026-12-19T01:47:33Z"],
      ["assistant", "2026-12-19T01:52:00Z"],
      ["user", "2026-12-19T06:53:00Z"],
      ["assistant", "2026-12-19T07:10:31Z"],
    ]);
  });

  it("re-homes same-clock session orphan assistants and protects run turns with propagated line_number in dropCopiesOfRun", () => {
    const branchedSession: TimelineTurn[] = [
      { role: "user", content: "先跑评估", created_at: "2026-07-10T00:25:00Z", line_number: 1600 },
      { role: "user", content: "关联数据", created_at: "2026-07-10T00:38:05Z", line_number: 1708 },
      { role: "assistant", content: "评估已完成。", created_at: "2026-07-10T00:29:26Z", line_number: 6845 },
    ];
    const healed = normalizeTimeline(branchedSession);
    expect(healed.turns.map((t) => [t.role, t.created_at])).toEqual([
      ["user", "2026-07-10T00:25:00Z"],
      ["assistant", "2026-07-10T00:29:26Z"],
      ["user", "2026-07-10T00:38:05Z"],
    ]);
    expect(normalizeTimeline(healed.turns).changed).toBe(false);

    // A previously completed Memento run whose user turn acquired line_number must NOT be deleted by dropCopiesOfRun
    const prevRunWithLine: TimelineTurn[] = [
      { role: "user", content: "继续", created_at: "2026-12-20T01:00:00Z", line_number: 10 },
      { role: "assistant", content: "第一轮已完成", created_at: "2026-12-20T01:01:00Z", task_id: "task-1" },
      { role: "user", content: "继续", created_at: "2026-12-20T01:03:00Z", line_number: 20 },
      { role: "assistant", content: "半截回复", created_at: "2026-12-20T01:03:10Z", line_number: 21 },
    ];
    const dropped = dropCopiesOfRun(prevRunWithLine, "继续", "第二轮已完成", Date.parse("2026-12-20T01:03:00Z"));
    expect(dropped).toHaveLength(2);
    expect(dropped[1]!.task_id).toBe("task-1");
  });
});
