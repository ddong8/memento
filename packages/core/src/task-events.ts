import type { TaskEvent } from "./events.js";
import { resolveCoreLocale, type CoreLocale } from "./locale.js";

export const MAX_MERGED_TASK_EVENTS = 500;

function isPinnedTaskEvent(e: TaskEvent): boolean {
  if (e.kind === "question" || e.kind === "subagent" || e.kind === "steer") return true;
  if (e.kind === "background" || e.kind === "usage" || e.kind === "session") return true;
  if (e.kind === "checkpoint" || e.kind === "worktree" || e.kind === "workspace") return true;
  if (e.kind === "tool" && e.status === "background") return true;
  return false;
}

function trimMergedTaskEvents(list: TaskEvent[], limit = MAX_MERGED_TASK_EVENTS): TaskEvent[] {
  if (list.length <= limit) return list;
  const toDrop = list.length - limit;
  let dropped = 0;
  const kept: TaskEvent[] = [];
  for (const e of list) {
    if (dropped < toDrop && !isPinnedTaskEvent(e)) {
      dropped++;
      continue;
    }
    kept.push(e);
  }
  if (kept.length <= limit) return kept;
  // Extreme case where pinned events alone exceed the cap: keep active/waiting questions, approvals,
  // running subagents, user follow-ups (steer), and singleton summaries first.
  const overflow = kept.length - limit;
  let removed = 0;
  const bounded: TaskEvent[] = [];
  for (const e of kept) {
    const mustKeep =
      (e.kind === "question" && (e.status === "waiting" || !e.status || e.approval === true)) ||
      (e.kind === "subagent" && (e.status === "running" || !e.status)) ||
      e.kind === "steer" ||
      e.kind === "usage" ||
      e.kind === "session" ||
      e.kind === "background";
    if (removed < overflow && !mustKeep) {
      removed++;
      continue;
    }
    bounded.push(e);
  }
  return bounded.length <= limit ? bounded : bounded.slice(-limit);
}

/**
 * A tool step arrives as "running" and again when it's done; keep one row per
 * tool id, updated in place. High-frequency non-timeline deltas (`thinking`, `text`,
 * `text_delta`) are skipped, singleton status events (`usage`, `session`, `background`)
 * coalesce in place, and the list stays bounded while preserving pinned/question/subagent/approval events.
 */
export function mergeTaskEvent(events: readonly TaskEvent[], event: TaskEvent): TaskEvent[] {
  if (event.kind === "thinking" || event.kind === "text" || event.kind === "text_delta") {
    return Array.isArray(events) ? (events as TaskEvent[]) : [...events];
  }
  if ((event.kind === "tool" || event.kind === "question" || event.kind === "subagent" || event.kind === "checkpoint") && event.id) {
    const i = events.findIndex((e) => e.kind === event.kind && e.id === event.id);
    if (i >= 0) {
      const next = events.slice();
      next[i] = { ...events[i], ...event } as TaskEvent;
      return next;
    }
  }
  if (event.kind === "usage" || event.kind === "session") {
    const i = events.findIndex((e) => e.kind === event.kind);
    if (i >= 0) {
      const next = events.slice();
      next[i] = { ...events[i], ...event } as TaskEvent;
      return next;
    }
  }
  // A snapshot of what's still running in the background: the latest one replaces the last
  if (event.kind === "background") {
    return trimMergedTaskEvents([...events.filter((e) => e.kind !== "background"), event]);
  }
  return trimMergedTaskEvents([...events, event]);
}

/** 3,640 万 / 1.2 亿 / 8,500 (or 36.4M / 1.2B / 8,500 in English): a token count the way the run summary shows it. */
export function formatTokenCount(n: number, locale?: string): string {
  const lang: CoreLocale = resolveCoreLocale(locale);
  if (lang === "en") {
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e4) return `${Math.round(n / 1e3).toLocaleString("en-US")}K`;
    return Math.round(n).toLocaleString("en-US");
  }
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)} 亿`;
  if (n >= 1e4) return `${Math.round(n / 1e4).toLocaleString("en-US")} 万`;
  return Math.round(n).toLocaleString("en-US");
}

/**
 * "12 步 · 读取 85 万 token（缓存命中 96%） · $0.21 · 3 分 4 秒" from a run's tool steps and usage. The
 * tokens are what all of the run's requests read, the cache included: each step carries the whole
 * context, so this is what a long run in a big session reads. A cache hit is billed at a tenth of a fresh
 * read, so the hit share says how much of that is cheap (VS Code shows neither, which made a memento run
 * look many times dearer than the same work there).
 */
export function taskRunSummary(events: readonly TaskEvent[], locale?: string): string {
  const lang: CoreLocale = resolveCoreLocale(locale);
  const isEn = lang === "en";
  let steps = 0;
  let subagents = 0;
  let usage: Extract<TaskEvent, { kind: "usage" }> | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "tool") steps++;
    else if (e.kind === "subagent") subagents++;
    else if (!usage && e.kind === "usage") usage = e;
  }
  const parts = [isEn ? `${steps} ${steps === 1 ? "step" : "steps"}` : `${steps} 步`];
  if (subagents > 0) {
    parts.push(isEn ? `${subagents} ${subagents === 1 ? "subagent" : "subagents"}` : `${subagents} 个子智能体`);
  }
  if (usage?.kind === "usage") {
    const read = usage.input_tokens;
    if (typeof read === "number" && read > 0) {
      const cached = usage.cache_read_tokens;
      // Rounded down: a run that missed the cache at all doesn't read as 100%
      const hit = typeof cached === "number" && cached > 0 ? Math.floor((Math.min(cached, read) / read) * 100) : 0;
      if (isEn) {
        parts.push(
          hit > 0
            ? `${formatTokenCount(read, lang)} tokens read (${hit}% cached)`
            : `${formatTokenCount(read, lang)} tokens read`,
        );
      } else {
        parts.push(hit > 0 ? `读取 ${formatTokenCount(read, lang)} token（缓存命中 ${hit}%）` : `读取 ${formatTokenCount(read, lang)} token`);
      }
    }
    const cost = usage.cost_usd;
    if (typeof cost === "number" && cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`);
    const ms = usage.duration_ms;
    if (typeof ms === "number" && ms > 0) {
      const s = Math.round(ms / 1000);
      if (isEn) {
        parts.push(s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
      } else {
        parts.push(s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`);
      }
    }
  }
  return parts.join(" · ");
}

/** What kind of step a tool call is, whichever agent made it (Claude Code, Codex, Antigravity, WorkBuddy). */
export type TaskToolKind = "command" | "read" | "edit" | "write" | "list" | "search" | "web" | "agent" | "todo" | "task" | "question" | "mcp" | "other";

const TOOL_KINDS: Record<string, TaskToolKind> = {
  Bash: "command", BashOutput: "command", Shell: "command", run_command: "command", command_status: "command",
  Read: "read", read_file: "read", view_file: "read", view_file_outline: "read", view_code_item: "read", NotebookRead: "read", ImageView: "read",
  Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", edit_file: "edit", replace_file_content: "edit", multi_replace_file_content: "edit", Diff: "edit",
  Write: "write", write_file: "write", write_to_file: "write", ImageGen: "write",
  LS: "list", list_dir: "list",
  Grep: "search", Glob: "search", grep_search: "search", find_by_name: "search", codebase_search: "search", ToolSearch: "search",
  WebSearch: "web", WebFetch: "web", search_web: "web", read_url_content: "web", view_content_chunk: "web",
  Task: "agent", Agent: "agent", invoke_subagent: "agent", manage_subagents: "agent", define_subagent: "agent", send_message: "agent",
  swarm: "agent", run_workflow: "agent",
  spawn_agent: "agent", send_input: "agent", wait_agent: "agent", close_agent: "agent", collab_agent_tool_call: "agent",
  TeamCreate: "agent", TeamDelete: "agent", SendMessage: "agent",
  TodoWrite: "todo", Plan: "todo",
  TaskOutput: "task", TaskStop: "task", KillShell: "task", manage_task: "task", schedule: "task", Monitor: "task",
  AskUserQuestion: "question", ask_question: "question",
};

/** "Bash: `ls`" -> "Bash": a badge's tool name with its detail. */
const toolKey = (name: string) => (name.includes(":") ? (name.split(":")[0] ?? "").trim() : name);
/** A table entry, never one Object.prototype has ("constructor"). */
const own = <T>(table: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

export function taskToolKind(name: string | undefined): TaskToolKind {
  if (!name) return "other";
  const clean = toolKey(name);
  return own(TOOL_KINDS, clean) ?? (clean.startsWith("mcp__") ? "mcp" : "other");
}

const TOOL_LABELS: Record<string, string> = {
  Bash: "运行命令", BashOutput: "运行命令", Shell: "运行命令", run_command: "运行命令", command_status: "命令进度",
  Read: "读取", read_file: "读取", view_file: "读取", view_file_outline: "查看大纲", view_code_item: "读取", NotebookRead: "读取", ImageView: "查看图片",
  Write: "新建文件", write_file: "写入文件", write_to_file: "写入文件", ImageGen: "生成图片",
  Edit: "修改", MultiEdit: "修改", NotebookEdit: "修改", edit_file: "修改", replace_file_content: "修改", multi_replace_file_content: "修改", Diff: "本轮改动",
  LS: "查看目录", list_dir: "查看目录",
  Grep: "查找", Glob: "查找", grep_search: "查找", find_by_name: "查找", codebase_search: "查找",
  WebSearch: "搜索网页", search_web: "搜索网页", WebFetch: "打开网页", read_url_content: "打开网页", view_content_chunk: "打开网页",
  Task: "派子任务", Agent: "派子任务", invoke_subagent: "派子任务", manage_subagents: "管理子任务", define_subagent: "定义子智能体", send_message: "发消息",
  swarm: "多智能体协同", run_workflow: "编排工作流",
  spawn_agent: "派子智能体", send_input: "向子智能体发消息", wait_agent: "等待子智能体", close_agent: "关闭子智能体", collab_agent_tool_call: "多智能体协同",
  TeamCreate: "创建协作团队", TeamDelete: "解散团队", SendMessage: "团队消息",
  TaskOutput: "任务输出", TaskStop: "停止后台任务", KillShell: "停止后台任务", manage_task: "管理后台任务", schedule: "定时",
  Monitor: "监视", TodoWrite: "更新待办", Plan: "制定计划", ToolSearch: "加载工具", Skill: "使用技能",
  AskUserQuestion: "提问", ask_question: "提问",
};

const TOOL_LABELS_EN: Record<string, string> = {
  Bash: "Run command", BashOutput: "Run command", Shell: "Run command", run_command: "Run command", command_status: "Command status",
  Read: "Read", read_file: "Read", view_file: "Read", view_file_outline: "View outline", view_code_item: "Read", NotebookRead: "Read", ImageView: "View image",
  Write: "Create file", write_file: "Write file", write_to_file: "Write file", ImageGen: "Generate image",
  Edit: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit", edit_file: "Edit", replace_file_content: "Edit", multi_replace_file_content: "Edit", Diff: "Turn diff",
  LS: "List directory", list_dir: "List directory",
  Grep: "Search", Glob: "Search", grep_search: "Search", find_by_name: "Search", codebase_search: "Search",
  WebSearch: "Web search", search_web: "Web search", WebFetch: "Open web page", read_url_content: "Open web page", view_content_chunk: "Open web page",
  Task: "Subtask", Agent: "Subtask", invoke_subagent: "Subtask", manage_subagents: "Manage subtasks", define_subagent: "Define subagent", send_message: "Send message",
  swarm: "Multi-agent swarm", run_workflow: "Run workflow",
  spawn_agent: "Spawn subagent", send_input: "Message subagent", wait_agent: "Wait for subagent", close_agent: "Close subagent", collab_agent_tool_call: "Multi-agent swarm",
  TeamCreate: "Create team", TeamDelete: "Disband team", SendMessage: "Team message",
  TaskOutput: "Task output", TaskStop: "Stop task", KillShell: "Stop task", manage_task: "Manage task", schedule: "Schedule",
  Monitor: "Monitor", TodoWrite: "Update todos", Plan: "Plan", ToolSearch: "Load tool", Skill: "Use skill",
  AskUserQuestion: "Question", ask_question: "Question",
};

/** What a tool call does, in the user's words; "memento-memory · memory_search" for an MCP tool. */
export function taskToolLabel(name: string | undefined, locale?: string): string {
  const isEn = resolveCoreLocale(locale) === "en";
  if (!name) return isEn ? "Tool" : "工具";
  const clean = toolKey(name);
  const label = own(isEn ? TOOL_LABELS_EN : TOOL_LABELS, clean);
  if (label) return label;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(clean);
  return mcp ? `${mcp[1]} · ${mcp[2]}` : clean;
}

/** What happened to a follow-up the user sent to a running task. */
export function steerNote(status: string | undefined, locale?: string): string {
  if (resolveCoreLocale(locale) === "en") {
    switch (status) {
      case "queued":
        return "Queued; will be sent once this turn finishes";
      case "late":
        return "Missed this turn; will send automatically when it finishes";
      case "unsupported":
        return "This agent can't read mid-run input; will send automatically after this turn";
      default:
        return "Delivered; will be read on the next step";
    }
  }
  switch (status) {
    case "queued":
      return "已排队，这轮结束后自动发送";
    case "late":
      return "没赶上这一轮，这轮结束后自动接着发";
    case "unsupported":
      return "这个智能体运行中读不了补充，这轮结束后自动接着发";
    default:
      return "已送达，会在下一步读到";
  }
}
