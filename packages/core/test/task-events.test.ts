import { describe, expect, it } from "vitest";

import {
  MAX_MERGED_TASK_EVENTS,
  formatTokenCount,
  mergeTaskEvent,
  resolveCoreLocale,
  steerNote,
  taskRunSummary,
  taskToolKind,
  taskToolLabel,
  type TaskEvent,
} from "../src/index.js";

describe("task events", () => {
  it("updates a tool step in place and appends the rest", () => {
    let events: TaskEvent[] = [];
    events = mergeTaskEvent(events, { kind: "tool", id: "t1", name: "Bash", detail: "ls", status: "running" });
    events = mergeTaskEvent(events, { kind: "steer", text: "顺便看 README", status: "sent" });
    events = mergeTaskEvent(events, { kind: "tool", id: "t1", status: "done", output: "README.md" });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: "tool", detail: "ls", status: "done", output: "README.md" });
  });

  it("summarizes steps, cost and time", () => {
    expect(
      taskRunSummary([
        { kind: "tool", id: "a" },
        { kind: "tool", id: "b" },
        { kind: "usage", cost_usd: 0.1137, duration_ms: 124000 },
      ]),
    ).toBe("2 步 · $0.11 · 2 分 4 秒");
    expect(taskRunSummary([{ kind: "tool" }, { kind: "usage", duration_ms: 3986 }])).toBe("1 步 · 4 秒");
    expect(taskRunSummary([{ kind: "tool" }, { kind: "usage", input_tokens: 36_402_801, cost_usd: 5.78 }])).toBe("1 步 · 读取 3,640 万 token · $5.78");
  });

  it("says how much of what a run read came from the cache", () => {
    expect(
      taskRunSummary([{ kind: "tool" }, { kind: "usage", input_tokens: 36_402_801, cache_read_tokens: 35_600_000, cache_write_tokens: 790_000, cost_usd: 5.78 }]),
    ).toBe("1 步 · 读取 3,640 万 token（缓存命中 97%） · $5.78");
    // Rounded down, so a run with any miss never shows 100%
    expect(taskRunSummary([{ kind: "usage", input_tokens: 1_000_000, cache_read_tokens: 999_900 }])).toBe("0 步 · 读取 100 万 token（缓存命中 99%）");
    // A cold run: nothing came from the cache
    expect(taskRunSummary([{ kind: "usage", input_tokens: 200_000, cache_read_tokens: 0, cache_write_tokens: 199_000 }])).toBe("0 步 · 读取 20 万 token");
  });

  it("formats token counts in 万 / 亿", () => {
    expect(formatTokenCount(8500)).toBe("8,500");
    expect(formatTokenCount(342_668)).toBe("34 万");
    expect(formatTokenCount(172_229_033)).toBe("1.7 亿");
  });

  it("labels tools by what they do", () => {
    expect(taskToolLabel("Bash")).toBe("运行命令");
    expect(taskToolLabel("Shell")).toBe("运行命令");
    expect(taskToolLabel("Bash: `du -sh ~/.memento`")).toBe("运行命令");
    expect(taskToolLabel("TaskOutput")).toBe("任务输出");
    expect(taskToolLabel("mcp.search")).toBe("mcp.search");
    expect(taskToolLabel("constructor")).toBe("constructor");
  });

  it("labels and sorts every agent's tools, Antigravity's and MCP's too", () => {
    expect(taskToolLabel("read_file")).toBe("读取");
    expect(taskToolLabel("view_file")).toBe("读取");
    expect(taskToolLabel("edit_file")).toBe("修改");
    expect(taskToolLabel("replace_file_content")).toBe("修改");
    expect(taskToolLabel("write_to_file")).toBe("写入文件");
    expect(taskToolLabel("run_command")).toBe("运行命令");
    expect(taskToolLabel("TaskStop")).toBe("停止后台任务");
    expect(taskToolLabel("mcp__memento-memory__memory_search")).toBe("memento-memory · memory_search");
    expect(taskToolKind("view_file")).toBe("read");
    expect(taskToolKind("Edit")).toBe("edit");
    expect(taskToolKind("write_file")).toBe("write");
    expect(taskToolKind("grep_search")).toBe("search");
    expect(taskToolKind("mcp__x__y")).toBe("mcp");
    expect(taskToolKind("Read: Read a.md")).toBe("read");
    expect(taskToolKind("toString")).toBe("other");
    expect(taskToolKind(undefined)).toBe("other");
  });

  it("supports optional en-US locale for token counts, summaries, tool labels, and steer notes", () => {
    expect(formatTokenCount(8500, "en-US")).toBe("8,500");
    expect(formatTokenCount(342_668, "en-US")).toBe("343K");
    expect(formatTokenCount(36_402_801, "en-US")).toBe("36.4M");
    expect(formatTokenCount(1_250_000_000, "en-US")).toBe("1.3B");

    expect(
      taskRunSummary(
        [
          { kind: "tool", id: "a" },
          { kind: "subagent", id: "s1", name: "helper" },
          { kind: "usage", input_tokens: 36_402_801, cache_read_tokens: 35_600_000, cost_usd: 5.78, duration_ms: 124_000 },
        ],
        "en-US",
      ),
    ).toBe("1 step · 1 subagent · 36.4M tokens read (97% cached) · $5.78 · 2m 4s");

    expect(taskToolLabel("Bash", "en-US")).toBe("Run command");
    expect(taskToolLabel("read_file", "en-US")).toBe("Read");
    expect(taskToolLabel(undefined, "en-US")).toBe("Tool");
    expect(steerNote("late", "en-US")).toContain("Missed this turn");
    expect(steerNote("unsupported", "en-US")).toContain("can't read mid-run input");
    expect(steerNote("sent", "en-US")).toContain("Delivered");
  });

  it("normalizes short and regional locale codes via resolveCoreLocale and leaves zero Chinese characters in English mode", () => {
    expect(resolveCoreLocale()).toBe("zh");
    expect(resolveCoreLocale("")).toBe("zh");
    expect(resolveCoreLocale("zh")).toBe("zh");
    expect(resolveCoreLocale("zh-CN")).toBe("zh");
    expect(resolveCoreLocale("en")).toBe("en");
    expect(resolveCoreLocale("en-US")).toBe("en");
    expect(resolveCoreLocale("en-GB")).toBe("en");
    expect(resolveCoreLocale("EN_us")).toBe("en");

    const hasCjk = /[\u4e00-\u9fff]/;
    const allKnownTools = [
      "Bash", "BashOutput", "Shell", "run_command", "command_status",
      "Read", "read_file", "view_file", "view_file_outline", "view_code_item", "NotebookRead",
      "Write", "write_file", "write_to_file",
      "Edit", "MultiEdit", "NotebookEdit", "edit_file", "replace_file_content", "multi_replace_file_content",
      "LS", "list_dir",
      "Grep", "Glob", "grep_search", "find_by_name", "codebase_search",
      "WebSearch", "search_web", "WebFetch", "read_url_content", "view_content_chunk",
      "Task", "Agent", "invoke_subagent", "manage_subagents", "define_subagent", "send_message",
      "swarm", "run_workflow",
      "spawn_agent", "send_input", "wait_agent", "close_agent", "collab_agent_tool_call",
      "TeamCreate", "TeamDelete", "SendMessage",
      "TaskOutput", "TaskStop", "KillShell", "manage_task", "schedule",
      "Monitor", "TodoWrite", "ToolSearch", "Skill",
      "AskUserQuestion", "ask_question",
      undefined,
    ];

    for (const loc of ["en", "en-US", "en-GB"] as const) {
      for (const tool of allKnownTools) {
        const label = taskToolLabel(tool, loc);
        expect(label.length).toBeGreaterThan(0);
        expect(hasCjk.test(label), `tool=${String(tool)} loc=${loc} label=${label}`).toBe(false);
      }

      for (const n of [0, 8500, 12_345, 342_668, 36_402_801, 1_250_000_000]) {
        expect(hasCjk.test(formatTokenCount(n, loc))).toBe(false);
      }

      const pluralSummary = taskRunSummary(
        [
          { kind: "tool", id: "1" },
          { kind: "tool", id: "2" },
          { kind: "subagent", id: "s1" },
          { kind: "subagent", id: "s2" },
          { kind: "usage", input_tokens: 200_000, cache_read_tokens: 0, cost_usd: 0.004, duration_ms: 42_000 },
        ],
        loc,
      );
      expect(pluralSummary).toBe("2 steps · 2 subagents · 200K tokens read · $0.004 · 42s");
      expect(hasCjk.test(pluralSummary)).toBe(false);

      for (const status of ["sent", "late", "unsupported", undefined] as const) {
        const note = steerNote(status, loc);
        expect(hasCjk.test(note), `status=${String(status)} loc=${loc} note=${note}`).toBe(false);
      }
    }

    // Explicit "zh" produces identical Chinese output to default
    expect(taskToolLabel("Bash", "zh")).toBe("运行命令");
    expect(formatTokenCount(342_668, "zh")).toBe("34 万");
    expect(steerNote("late", "zh")).toBe("没赶上这一轮，这轮结束后自动接着发");
  });

  it("handles queued and delivered steer statuses and typed event extensions cleanly", () => {
    expect(steerNote("queued", "zh")).toContain("已排队");
    expect(steerNote("delivered", "zh")).toContain("已送达");
    expect(steerNote("queued", "en-US")).toContain("Queued");
    expect(/[\u4e00-\u9fff]/.test(steerNote("queued", "en-US"))).toBe(false);
    expect(steerNote("delivered", "en-US")).toContain("Delivered");
    expect(/[\u4e00-\u9fff]/.test(steerNote("delivered", "en-US"))).toBe(false);

    const events: TaskEvent[] = [
      { kind: "steer", text: "补充要求", status: "queued" },
      { kind: "steer", text: "补充要求2", status: "delivered" },
      { kind: "question", id: "q1", question: "允许命令?", approval: true, status: "waiting" },
      { kind: "workspace", status: "synced", left_behind: [{ path: "big.bin", size: 99_000_000 }] },
    ];
    expect(events).toHaveLength(4);
  });

  it("skips high-frequency thinking/text/text_delta events and coalesces singleton usage/session events in place", () => {
    let events: TaskEvent[] = [];
    events = mergeTaskEvent(events, { kind: "session", session_id: "s-1", model: "claude" });
    const afterSession = events;
    // Non-timeline streaming deltas are ignored without copying/bloating the array
    events = mergeTaskEvent(events, { kind: "thinking", text: "pondering..." });
    events = mergeTaskEvent(events, { kind: "text", text: "draft" });
    events = mergeTaskEvent(events, { kind: "text_delta", text: "chunk" });
    expect(events).toBe(afterSession);
    expect(events).toHaveLength(1);

    // Coalescing session & usage in place avoids duplicate entries
    events = mergeTaskEvent(events, { kind: "usage", input_tokens: 1000, cost_usd: 0.01 });
    events = mergeTaskEvent(events, { kind: "tool", id: "t1", name: "Read", status: "running" });
    events = mergeTaskEvent(events, { kind: "session", session_id: "s-1", model: "claude-latest" });
    events = mergeTaskEvent(events, { kind: "usage", input_tokens: 5000, cost_usd: 0.05, duration_ms: 4000 });
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ kind: "session", session_id: "s-1", model: "claude-latest" });
    expect(events[1]).toEqual({ kind: "usage", input_tokens: 5000, cost_usd: 0.05, duration_ms: 4000 });
    expect(events[2]).toMatchObject({ kind: "tool", id: "t1" });
  });

  it("bounds merged events to MAX_MERGED_TASK_EVENTS while preserving pinned question/approval/subagent/summary events", () => {
    let events: TaskEvent[] = [];
    events = mergeTaskEvent(events, { kind: "session", session_id: "s-keep" });
    events = mergeTaskEvent(events, { kind: "question", id: "q-keep", question: "允许执行？", approval: true, status: "waiting" });
    events = mergeTaskEvent(events, { kind: "subagent", id: "sub-keep", name: "helper", status: "running" });
    events = mergeTaskEvent(events, { kind: "usage", input_tokens: 12_000, cost_usd: 0.02 });
    events = mergeTaskEvent(events, { kind: "checkpoint", id: "cp-keep", status: "created" });

    for (let i = 0; i < MAX_MERGED_TASK_EVENTS + 120; i++) {
      events = mergeTaskEvent(events, { kind: "tool", id: `tool-${i}`, name: "Read", status: "done" });
    }

    expect(events).toHaveLength(MAX_MERGED_TASK_EVENTS);
    // Pinned events survive trimming
    expect(events.some((e) => e.kind === "session" && e.session_id === "s-keep")).toBe(true);
    expect(events.some((e) => e.kind === "question" && e.id === "q-keep")).toBe(true);
    expect(events.some((e) => e.kind === "subagent" && e.id === "sub-keep")).toBe(true);
    expect(events.some((e) => e.kind === "usage" && e.input_tokens === 12_000)).toBe(true);
    expect(events.some((e) => e.kind === "checkpoint" && e.id === "cp-keep")).toBe(true);
    // Oldest ordinary tools were dropped, newest retained
    expect(events.some((e) => e.kind === "tool" && e.id === "tool-0")).toBe(false);
    expect(events.some((e) => e.kind === "tool" && e.id === `tool-${MAX_MERGED_TASK_EVENTS + 119}`)).toBe(true);
  });

  it("updates matched events immutably at the exact index and summarizes unmerged timelines using the latest usage event", () => {
    const initial: readonly TaskEvent[] = Object.freeze([
      { kind: "session", session_id: "s-1", model: "v1" },
      { kind: "tool", id: "t1", name: "Read", status: "running" },
      { kind: "question", id: "q1", question: "proceed?", status: "waiting" },
      { kind: "subagent", id: "sub1", name: "worker", status: "running" },
      { kind: "checkpoint", id: "cp1", status: "created" },
      { kind: "usage", input_tokens: 1000, cost_usd: 0.01 },
    ]);

    const afterTool = mergeTaskEvent(initial, { kind: "tool", id: "t1", status: "done", output: "ok" });
    expect(afterTool).not.toBe(initial);
    expect(initial[1]).toEqual({ kind: "tool", id: "t1", name: "Read", status: "running" });
    expect(afterTool[1]).toEqual({ kind: "tool", id: "t1", name: "Read", status: "done", output: "ok" });
    expect(afterTool[0]).toBe(initial[0]);

    const afterUsage = mergeTaskEvent(afterTool, { kind: "usage", input_tokens: 9000, cost_usd: 0.09 });
    expect(afterUsage[5]).toEqual({ kind: "usage", input_tokens: 9000, cost_usd: 0.09 });
    expect(afterTool[5]).toEqual({ kind: "usage", input_tokens: 1000, cost_usd: 0.01 });

    // taskRunSummary uses a reverse scan to pick the latest usage event even when raw events have multiple usage rows
    const rawTimeline: TaskEvent[] = [
      { kind: "tool", id: "a" },
      { kind: "usage", input_tokens: 10_000, cache_read_tokens: 5_000, cost_usd: 0.02, duration_ms: 5_000 },
      { kind: "subagent", id: "s1" },
      { kind: "tool", id: "b" },
      { kind: "usage", input_tokens: 50_000, cache_read_tokens: 45_000, cost_usd: 0.12, duration_ms: 65_000 },
    ];
    expect(taskRunSummary(rawTimeline)).toBe("2 步 · 1 个子智能体 · 读取 5 万 token（缓存命中 90%） · $0.12 · 1 分 5 秒");
    expect(taskRunSummary(rawTimeline, "en-US")).toBe("2 steps · 1 subagent · 50K tokens read (90% cached) · $0.12 · 1m 5s");
    expect(taskRunSummary([])).toBe("0 步");
  });
});
