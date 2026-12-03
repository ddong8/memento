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
