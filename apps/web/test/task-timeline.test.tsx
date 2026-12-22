// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TaskTimeline, { isRenderableTimelineEvent, stepFiles } from "../src/components/TaskTimeline";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import ExecutionCard, { type ToolCallItem } from "../src/components/ExecutionCard";
import { MediaInspectorProvider, useMediaInspector } from "../src/components/viewers/MediaInspectorContext";
import { fileDevice } from "../src/lib/file-devices";
import type { TaskEvent } from "@memento/core";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("TaskTimeline", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("handles long bash command without overflowing and parses label correctly", () => {
    const longBash = "du -sh ~/.memento ~/.workbuddy ~/.Trash 2>/dev/null; ls -la /very/long/path/that/used/to/overflow/screen";
    const events: TaskEvent[] = [
      {
        kind: "tool",
        id: "tool_1",
        name: `Bash: \`${longBash}\``,
        detail: `Bash: \`${longBash}\``,
        status: "done",
      },
      {
        kind: "tool",
        id: "tool_2",
        name: "TaskOutput",
        detail: "TaskOutput",
        status: "done",
      },
    ];

    act(() => {
      root.render(<TaskTimeline events={events} running={false} taskId="task-1" />);
    });

    // Check parsed tool labels
    const textContent = container.textContent || "";
    expect(textContent).toContain("运行命令");
    expect(textContent).toContain("任务输出");

    // Check buttons have overflow and width constraints
    const buttons = container.querySelectorAll("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of Array.from(buttons)) {
      if (btn.textContent?.includes("运行命令")) {
        expect(btn.style.overflow).toBe("hidden");
        expect(btn.style.maxWidth).toBe("100%");
      }
    }

    // Check check icons are rendered
    const checkIcons = container.querySelectorAll("svg");
    expect(checkIcons.length).toBeGreaterThanOrEqual(2);
  });

  it("shows the file a read or edit step worked on, name first", () => {
    const events: TaskEvent[] = [
      { kind: "tool", id: "r", name: "Read", detail: "/Users/me/dev/app/src/main.ts", status: "done" },
      { kind: "tool", id: "e", name: "Edit", detail: "src/a.ts, src/b.ts", status: "done" },
      { kind: "tool", id: "v", name: "view_file", detail: "C:\\work\\notes.md:10-40", status: "running" },
      { kind: "tool", id: "w", name: "Write", detail: "Writing the summary", status: "done" },
    ];
    act(() => {
      root.render(<TaskTimeline events={events} running taskId="task-2" />);
    });
    const text = container.textContent || "";
    expect(text).toContain("main.ts");
    expect(text).toContain("/Users/me/dev/app/src");
    expect(text).toContain("a.ts, b.ts");
    expect(text).toContain("notes.md:10-40");
    expect(text).toContain("Writing the summary");
    const fullPaths = Array.from(container.querySelectorAll("span[data-full-path]")).map((el) => el.getAttribute("data-full-path"));
    expect(fullPaths).toContain("/Users/me/dev/app/src/main.ts");
    expect(fullPaths).toContain("src/a.ts\nsrc/b.ts");
    // Without the workbench around, file names aren't links.
    expect(container.querySelectorAll('[role="link"]').length).toBe(0);
  });

  it("renders nested collapsible subagent and swarm cards and groups child tool steps inside them", () => {
    const events: TaskEvent[] = [
      {
        kind: "subagent",
        id: "sub_1",
        name: "CodeReviewer",
        role: "researcher",
        agent_type: "subagent",
        detail: "审查后端接口",
        status: "running",
      },
      {
        kind: "tool",
        id: "child_read",
        at: "2026-12-19T07:56:03Z",
        name: "Read",
        detail: "/Users/me/dev/app/src/api.ts",
        status: "done",
        subagent_id: "sub_1",
        subagent_name: "CodeReviewer",
      },
      {
        kind: "subagent",
        id: "swarm_1",
        name: "worker-1",
        agent_type: "swarm",
        detail: "构建 Web",
        status: "done",
        output: "构建完成，0 错误",
      },
    ];

    act(() => {
      root.render(<TaskTimeline events={events} running taskId="task-sub" />);
    });

    const text = container.textContent || "";
    expect(text).toContain("子智能体");
    expect(text).toContain("CodeReviewer");
    expect(text).toContain("1 步");
    expect(text).toContain("子任务执行中");
    expect(text).toContain("最近更新");
    // Running subagent is auto-expanded, showing its nested tool step
    expect(text).toContain("api.ts");
    // Completed swarm card is collapsed by default, hiding its output until clicked
    expect(text).toContain("Swarm");
    expect(text).toContain("worker-1");
    expect(text).not.toContain("构建完成，0 错误");
    // Summary includes subagent count
    expect(text).toContain("2 个子智能体");

    // Click the completed swarm header to expand its output
    const swarmBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("worker-1"));
    expect(swarmBtn).toBeTruthy();
    act(() => swarmBtn!.click());
    expect(container.textContent || "").toContain("构建完成，0 错误");

    // Click the running subagent header to collapse its nested tools
    const subBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("CodeReviewer"));
    expect(subBtn).toBeTruthy();
    act(() => subBtn!.click());
    expect(container.textContent || "").not.toContain("api.ts");
  });

  it("renders a distinct background badge for backgrounded tools and keeps them pinned when collapsed", () => {
    const events: TaskEvent[] = [
      { kind: "tool", id: "bg_1", name: "run_command", detail: "kubectl exec deploy/filmkit -- tail -f daemon.log", status: "background", output: "已转入后台持续运行（task-2）" },
      ...Array.from({ length: 7 }, (_, i) => ({
        kind: "tool" as const,
        id: `t_${i}`,
        name: "Read",
        detail: `src/f${i}.ts`,
        status: "done" as const,
      })),
    ];
    act(() => {
      root.render(<TaskTimeline events={events} running taskId="task-bg" />);
    });
    const text = container.textContent || "";
    // Pinned even with >6 newer steps, and labelled clearly as background rather than completed
    expect(text).toContain("kubectl exec deploy/filmkit");
    expect(text).toContain("后台运行中");
  });

  it("ignores non-renderable streaming events (thinking/text/background) so '全部 N 条' never counts invisible rows or expands empty", () => {
    // 1) Pure non-renderable streaming events (11 thinking/text/background events, 0 tool steps):
    //    must NOT render a bogus "全部 11 条" button with 0 visible rows.
    const invisibleOnly: TaskEvent[] = [
      ...Array.from({ length: 8 }, (_, i) => ({ kind: "thinking" as const, text: `thought ${i}` })),
      { kind: "text", text: "draft reply" },
      { kind: "text_delta", text: "more" },
      { kind: "background", tasks: [{ id: "bg-1", description: "poll" }] },
    ];
    expect(invisibleOnly.every((e) => !isRenderableTimelineEvent(e))).toBe(true);
    act(() => {
      root.render(<TaskTimeline events={invisibleOnly} running taskId="task-invis" />);
    });
    expect(container.textContent).toBe("");

    // 2) Mixed streaming events: 11 real tool steps interleaved with 15 thinking/text/background events
    //    including 6 trailing thinking events after the last tool.
    const onUserInteract = vi.fn();
    const mixedEvents: TaskEvent[] = [
      ...Array.from({ length: 11 }, (_, i) => [
        { kind: "thinking" as const, text: `pre-thought ${i}` },
        { kind: "tool" as const, id: `step_${i}`, name: "Read", detail: `src/file_${i}.ts`, status: "done" as const },
      ]).flat(),
      ...Array.from({ length: 6 }, (_, i) => ({ kind: "thinking" as const, text: `tail-thought ${i}` })),
      { kind: "text", text: "final answer text" },
      { kind: "background", tasks: [] },
    ];

    act(() => {
      root.render(<TaskTimeline events={mixedEvents} running taskId="task-mix" onUserInteract={onUserInteract} />);
    });

    // Collapsed header must report exact renderable count (11, not 30) and show all 6 recent tool rows (file_5..file_10)
    const collapsedText = container.textContent || "";
    expect(collapsedText).toContain("全部 11 条");
    expect(collapsedText).toContain("前面还有 5 条");
    expect(collapsedText).not.toContain("file_0.ts");
    expect(collapsedText).toContain("file_5.ts");
    expect(collapsedText).toContain("file_10.ts");

    // Clicking "全部 11 条" reveals all 11 rows and notifies parent ExecutionCard
    const toggleBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("全部 11 条"));
    expect(toggleBtn).toBeTruthy();
    act(() => toggleBtn!.click());

    expect(onUserInteract).toHaveBeenCalledTimes(1);
    const expandedText = container.textContent || "";
    expect(expandedText).toContain("只看最近");
    expect(expandedText).not.toContain("前面还有");
    for (let i = 0; i < 11; i++) {
      expect(expandedText).toContain(`file_${i}.ts`);
    }
  });

  it("keeps ExecutionCard expanded when user clicks '全部 N 条' mid-stream and reply text starts arriving", () => {
    const events: TaskEvent[] = Array.from({ length: 8 }, (_, i) => ({
      kind: "tool" as const,
      id: `t_${i}`,
      name: "Read",
      detail: `src/mod_${i}.ts`,
      status: "done" as const,
    }));
    const call: ToolCallItem = {
      id: "call_stream",
      name: "run_on_device",
      status: "running",
      args: { binary: "antigravity", prompt: "analyze" },
      result: { task_id: "t-stream", status: "running", events },
    };

    act(() => {
      root.render(<ExecutionCard call={call} parentContent="" userPrompt="analyze" />);
    });
    const showAllBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("全部 8 条"));
    expect(showAllBtn).toBeTruthy();
    act(() => showAllBtn!.click());
    expect(container.textContent || "").toContain("mod_0.ts");

    // Now the agent begins streaming reply text (parentContent becomes non-empty): card must NOT auto-collapse
    act(() => {
      root.render(<ExecutionCard call={call} parentContent="开始输出正文回答..." userPrompt="analyze" />);
    });
    expect(container.textContent || "").toContain("mod_0.ts");
    expect(container.textContent || "").toContain("mod_7.ts");
  });
});

describe("TaskTimeline in the workbench", () => {
  it("opens a file the task wrote, from the task's device, even when the step has no output", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    function Probe() {
      return <output data-active={useMediaInspector()?.activeMedia?.url ?? ""} />;
    }
    const events: TaskEvent[] = [
      { kind: "tool", id: "w", name: "Write", detail: "C:\\work\\report.md", status: "done" },
      { kind: "tool", id: "e", name: "Edit", detail: "/Users/me/app/main.ts", status: "done" },
    ];
    act(() => {
      root.render(
        <MediaInspectorProvider>
          <TaskTimeline events={events} running={false} taskId="t" device={{ id: "pc-1", name: "PC (Windows)" }} />
          <Probe />
        </MediaInspectorProvider>,
      );
    });
    const links = container.querySelectorAll<HTMLElement>('[role="link"]');
    // The .md previews in the workbench; a .ts file has no viewer, so it is just shown.
    expect(Array.from(links).map((l) => l.textContent)).toEqual(["report.md"]);
    act(() => links[0].click());
    expect(container.querySelector("output")?.dataset.active).toBe("C:\\work\\report.md");
    expect(fileDevice("C:/work/report.md")).toEqual({ id: "pc-1", name: "PC (Windows)" });
    act(() => root.unmount());
    container.remove();
  });
});

describe("stepFiles", () => {
  it("reads paths, path lists and line ranges", () => {
    expect(stepFiles("/a/b/c.ts")).toEqual([{ path: "/a/b/c.ts", range: "", name: "c.ts", dir: "/a/b" }]);
    expect(stepFiles("src/x.ts:10-40")).toEqual([{ path: "src/x.ts", range: "10-40", name: "x.ts", dir: "src" }]);
    expect(stepFiles("C:\\a\\b.md")).toEqual([{ path: "C:\\a\\b.md", range: "", name: "b.md", dir: "C:\\a" }]);
    expect(stepFiles("README.md")).toEqual([{ path: "README.md", range: "", name: "README.md", dir: "" }]);
    expect(stepFiles("/Users/me/My Docs/a.md").map((f) => f.name)).toEqual(["a.md"]);
    expect(stepFiles("a.ts, b.ts").map((f) => f.name)).toEqual(["a.ts", "b.ts"]);
  });

  it("leaves descriptions and cut-short lists as text", () => {
    expect(stepFiles("Reading the config")).toEqual([]);
    expect(stepFiles("Makefile")).toEqual([]);
    expect(stepFiles("a.ts, src/very/long/pa…")).toEqual([]);
    expect(stepFiles("Read file src/a.ts")).toEqual([]);
    expect(stepFiles("")).toEqual([]);
  });
});

describe("TaskTimeline bilingual i18n", () => {
  it("renders tool labels, steer notes, token counts, and run summary in English with zero Chinese characters when locale is en-US", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const events: TaskEvent[] = [
      { kind: "tool", id: "t1", name: "Bash", detail: "npm test", status: "done" },
      { kind: "tool", id: "t2", name: "read_file", detail: "src/app.ts", status: "done" },
      { kind: "steer", text: "also check types", status: "sent" },
      { kind: "compact", pre_tokens: 36_402_801 },
      { kind: "usage", input_tokens: 36_402_801, cache_read_tokens: 35_600_000, cost_usd: 1.25, duration_ms: 95_000 },
    ];
    try {
      act(() => {
        root.render(
          <I18nContext.Provider
            value={{ locale: "en-US", t: locales["en-US"].translations, setLocale: () => {} }}
          >
            <TaskTimeline events={events} running={false} taskId="task-en" />
          </I18nContext.Provider>,
        );
      });
      const text = container.textContent || "";
      expect(text).toContain("Run command");
      expect(text).toContain("Read");
      expect(text).toContain("Delivered; will be read on the next step");
      expect(text).toContain("36.4M");
      expect(text).toContain("2 steps · 36.4M tokens read (97% cached) · $1.25 · 1m 35s");
      expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
