import {
  AgentStreamParser,
  appendCappedText,
  clip,
  clipOutput,
  decode,
  firstLine,
  isObject,
  num,
  str,
  toolArgsDetail,
  toolResultText,
  type AgentEvent,
  type Json,
} from "./common.js";

/** An AskUserQuestion call Claude Code is holding open until the user answers (over its stdio control channel). */
interface PendingAsk {
  requestId: string;
  input: Json;
  questions: Json[];
  answers: Record<string, string>;
}

/** A tool call Claude Code wants the user to approve (any permission mode but full access). */
interface PendingApproval {
  requestId: string;
  tool: string;
  input: Json;
}

/** The choices on an approval card; anything else typed is a no, sent back to the agent as feedback. */
export const APPROVAL_ALLOW = "允许";
export const APPROVAL_ALLOW_ALL = "本次都允许";
export const APPROVAL_DENY = "拒绝";

/** One line saying what the agent wants to do, for the approval card. */
export function describeToolRequest(tool: string, input: Json): string {
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const path = s(input.file_path) || s(input.notebook_path) || s(input.path);
  if (tool === "Bash") return `运行命令：${clip(s(input.command), 300)}`;
  if (["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(tool) && path) return `${tool === "Write" ? "写入" : "修改"}文件：${path}`;
  if (tool === "WebFetch") return `访问网页：${s(input.url)}`;
  if (tool === "WebSearch") return `联网搜索：${s(input.query)}`;
  const brief = clip(JSON.stringify(input), 200);
  return `调用 ${tool}${brief && brief !== "{}" ? `：${brief}` : ""}`;
}

const denyTool = (requestId: string, message: string): Json => ({
  type: "control_response",
  response: { subtype: "success", request_id: requestId, response: { behavior: "deny", message } },
});

const allowTool = (requestId: string, updatedInput: Json): Json => ({
  type: "control_response",
  response: { subtype: "success", request_id: requestId, response: { behavior: "allow", updatedInput } },
});

/** Background task states Claude Code reports once a task is over (task_notification / task_updated). */
const TASK_ENDED = new Set(["completed", "failed", "stopped", "killed", "cancelled"]);

export class ClaudeStreamParser extends AgentStreamParser {
  constructor(opts: { approvals?: boolean } = {}) {
    super();
    this.askApprovals = opts.approvals === true;
  }

  override tracksBackgroundTasks = true;
  private result: string | undefined;
  private combinedTexts = "";
  private readonly asks: PendingAsk[] = [];
  private readonly approvals: PendingApproval[] = [];
  /** Tools the user allowed for the rest of this run ("本次都允许") */
  private readonly allowedTools = new Set<string>();
  /** Tool calls go to the user for approval (permission modes other than full access) instead of being allowed */
  private readonly askApprovals: boolean;
  private replies: Json[] = [];
  /** Set by the result event: user messages still waiting to be read. Zero means the run is done and stdin can be closed. */
  queuedTurns: number | undefined;
  finished = false;
  /** The last result was an error (a quota hit, an API error): nothing more comes from this run. */
  resultFailed = false;
  /** How big the session's context was at its latest request (what that request read, plus its answer). */
  contextTokens = 0;
  /** The limit that turned a request down (rate_limit_event with status "rejected"): which one, and when it resets (epoch s). */
  rejectedLimit: { type?: string; resetsAt?: number } | undefined;

  get finalText(): string | undefined {
    const combinedTexts = this.combinedTexts.trim();
    const res = this.result?.trim();
    if (!combinedTexts) return res || undefined;
    if (!res) return combinedTexts;
    if (combinedTexts.includes(res)) return combinedTexts;
    return appendCappedText(combinedTexts, res, "\n\n");
  }

  private readonly endedTasks = new Set<string>();
  private readonly taskDescriptions = new Map<string, string>();
  private readonly subagents = new Map<string, { name: string; role?: string }>();
  private readonly taskToSubagent = new Map<string, string>();

  /** What's still running in the background, for the page to say what the run waits on. */
  private backgroundEvent(): AgentEvent {
    return {
      kind: "background",
      tasks: [...this.activeBackgroundTasks].map((id) => {
        const description = this.taskDescriptions.get(id);
        return description ? { id, description } : { id };
      }),
    };
  }

  private startTask(id: string, description: string | undefined): AgentEvent | null {
    if (this.endedTasks.has(id) || this.activeBackgroundTasks.has(id)) return null;
    this.activeBackgroundTasks.add(id);
    if (description) this.taskDescriptions.set(id, clip(description, 160));
    return this.backgroundEvent();
  }

  private endTask(id: string): AgentEvent | null {
    this.endedTasks.add(id);
    if (!this.activeBackgroundTasks.delete(id)) return null;
    // Ended after the answer (it waited on the task): nothing is left running any more
    if (this.finished) this.isStillRunning = this.activeBackgroundTasks.size > 0;
    return this.backgroundEvent();
  }

  /** Control responses for the CLI's stdin, in order; each is handed out once. */
  takeReplies(): Json[] {
    const r = this.replies;
    this.replies = [];
    return r;
  }

  /**
   * The user's answer to one of the questions Claude asked (the oldest open one when no id is given).
   * Returns the events to show, or null when no question is waiting. Once every question of a call has
   * its answer, the reply to the CLI is queued for takeReplies().
   */
  answer(questionId: string | undefined, text: string): AgentEvent[] | null {
    const approval = this.approvals.find((a) => (questionId ? `${a.requestId}:approval` === questionId : true));
    if (approval && (questionId || this.asks.length === 0)) {
      this.approvals.splice(this.approvals.indexOf(approval), 1);
      const choice = text.trim();
      let answer: string;
      if (choice === APPROVAL_ALLOW || choice.startsWith(APPROVAL_ALLOW_ALL)) {
        if (choice.startsWith(APPROVAL_ALLOW_ALL)) this.allowedTools.add(approval.tool);
        this.replies.push(allowTool(approval.requestId, approval.input));
        answer = choice.startsWith(APPROVAL_ALLOW_ALL) ? `${APPROVAL_ALLOW_ALL} ${approval.tool}` : APPROVAL_ALLOW;
      } else {
        // A typed reply declines with that reply as feedback to the agent
        const feedback = choice === APPROVAL_DENY || !choice ? "用户拒绝了这个操作。" : `用户没有批准这个操作，回复：${choice}`;
        this.replies.push(denyTool(approval.requestId, feedback));
        answer = choice === APPROVAL_DENY || !choice ? APPROVAL_DENY : `拒绝：${clip(choice, 120)}`;
      }
      return [{ kind: "question", id: `${approval.requestId}:approval`, status: "answered", answer }];
    }
    for (const ask of this.asks) {
      // Claude reads the answers keyed by question text
      const key = (i: number) => str(ask.questions[i]!.question) ?? String(i);
      const index = ask.questions.findIndex((_, i) => (!questionId || `${ask.requestId}:${i}` === questionId) && ask.answers[key(i)] === undefined);
      if (index < 0) continue;
      ask.answers[key(index)] = text;
      const events: AgentEvent[] = [{ kind: "question", id: `${ask.requestId}:${index}`, status: "answered", answer: clip(text, 200) }];
      if (Object.keys(ask.answers).length >= ask.questions.length) {
        this.asks.splice(this.asks.indexOf(ask), 1);
        this.replies.push(allowTool(ask.requestId, { ...ask.input, answers: ask.answers }));
      }
      return events;
    }
    return null;
  }

  feed(line: string): AgentEvent[] | null {
    const d = decode(line);
    if (!d) return null;
    const events: AgentEvent[] = [];
    switch (d.type) {
      case "system":
        if (d.subtype === "init" && d.session_id != null) {
          this.sessionId = String(d.session_id);
          if (typeof d.model === "string") this.model = d.model;
          events.push({ kind: "session", session_id: this.sessionId, ...(d.model != null ? { model: d.model } : {}) });
        } else if (d.subtype === "task_started" && d.task_id != null) {
          // Background shells, subagents and the like; each one's end comes as task_notification
          // (or task_updated). A task still open when the agent exits is left running.
          const tid = String(d.task_id);
          const desc = str(d.description);
          const toolUseId = str(d.tool_use_id);
          if (toolUseId && this.subagents.has(toolUseId)) {
            this.taskToSubagent.set(tid, toolUseId);
          } else if (d.task_type === "local_agent" || d.task_type === "subagent" || d.task_type === "in_process_teammate") {
            const subId = toolUseId || tid;
            const subName = clip(desc || str(d.agent_name) || "Subagent", 80);
            this.subagents.set(subId, { name: subName, role: str(d.task_type) });
            this.taskToSubagent.set(tid, subId);
            events.push({
              kind: "subagent",
              id: subId,
              name: subName,
              agent_type: d.task_type === "in_process_teammate" ? "team" : "subagent",
              ...(desc ? { detail: clip(desc, 200) } : {}),
              status: "running",
            });
          }
          const started = this.startTask(tid, desc);
          if (started) events.push(started);
        } else if (d.subtype === "task_notification" && d.task_id != null) {
          const tid = String(d.task_id);
          const subId = this.taskToSubagent.get(tid);
          if (subId) {
            const st = String(d.status ?? "");
            const summary = str(d.summary) || str(d.output);
            events.push({
              kind: "subagent",
              id: subId,
              status: st === "failed" || st === "error" ? "failed" : "done",
              ...(summary ? { output: clipOutput(summary) } : {}),
            });
          }
          const ended = this.endTask(tid);
          if (ended) events.push(ended);
        } else if (d.subtype === "task_updated" && d.task_id != null) {
          const tid = String(d.task_id);
          const patch = isObject(d.patch) ? d.patch : {};
          if (TASK_ENDED.has(String(patch.status ?? "")) || patch.end_time != null) {
            const subId = this.taskToSubagent.get(tid);
            if (subId) {
              const st = String(patch.status ?? "");
              events.push({
                kind: "subagent",
                id: subId,
                status: st === "failed" || st === "error" ? "failed" : "done",
              });
            }
            const ended = this.endTask(tid);
            if (ended) events.push(ended);
          }
        } else if (d.subtype === "compact_boundary") {
          // Claude Code summarized the conversation so far (auto at the compact window, or /compact)
          const meta = isObject(d.compact_metadata) ? d.compact_metadata : {};
          events.push({
            kind: "compact",
            ...(str(meta.trigger) ? { trigger: str(meta.trigger) } : {}),
            ...(num(meta.pre_tokens) !== undefined ? { pre_tokens: meta.pre_tokens } : {}),
          });
        }
        break;
      case "assistant": {
        const parentToolUseId = str(d.parent_tool_use_id);
        const content = isObject(d.message) ? d.message.content : undefined;
        const msgUsage = isObject(d.message) && isObject(d.message.usage) ? d.message.usage : undefined;
        if (msgUsage && (!isObject(d.message) || d.message.model !== "<synthetic>") && !parentToolUseId) {
          const ctx = (num(msgUsage.input_tokens) ?? 0) + (num(msgUsage.cache_read_input_tokens) ?? 0) + (num(msgUsage.cache_creation_input_tokens) ?? 0);
          if (ctx > 0) this.contextTokens = ctx + (num(msgUsage.output_tokens) ?? 0);
        }
        if (Array.isArray(content)) {
          for (const block of content.filter(isObject)) {
            if (block.type === "text" && String(block.text ?? "").trim()) {
              const text = String(block.text);
              if (!parentToolUseId) {
                this.combinedTexts = appendCappedText(this.combinedTexts, text.trim(), "\n\n");
                events.push({ kind: "text", text });
              }
            } else if (block.type === "thinking" && String(block.thinking ?? "").trim()) {
              if (!parentToolUseId) {
                const thinking = String(block.thinking);
                events.push({ kind: "thinking", text: thinking });
              }
            } else if (block.type === "tool_use") {
              const name = str(block.name) ?? "tool";
              const input = isObject(block.input) ? block.input : {};
              const blockId = str(block.id);
              const detail = claudeToolDetail(name, input);
              if (!parentToolUseId && (name === "Agent" || name === "Task") && blockId) {
                const subName = clip(str(input.name) || str(input.subagent_type) || str(input.description) || "Subagent", 80);
                const subRole = str(input.subagent_type) || str(input.team_name);
                this.subagents.set(blockId, { name: subName, role: subRole });
                events.push({
                  kind: "subagent",
                  id: blockId,
                  name: subName,
                  ...(subRole ? { role: clip(subRole, 60) } : {}),
                  agent_type: input.team_name ? "team" : "subagent",
                  detail,
                  status: "running",
                });
              } else {
                const parentSub = parentToolUseId ? this.subagents.get(parentToolUseId) : undefined;
                events.push({
                  kind: "tool",
                  id: blockId,
                  name,
                  detail,
                  status: "running",
                  ...(parentToolUseId ? { subagent_id: parentToolUseId, ...(parentSub?.name ? { subagent_name: parentSub.name } : {}) } : {}),
                });
              }
            }
          }
        }
        break;
      }
      case "user": {
        const parentToolUseId = str(d.parent_tool_use_id);
        const content = isObject(d.message) ? d.message.content : undefined;
        if (Array.isArray(content)) {
          for (const block of content.filter(isObject)) {
            if (block.type !== "tool_result") continue;
            const resText = toolResultText(block.content);
            const toolUseId = str(block.tool_use_id);
            const bgMatch =
              // "…with ID: b1x2. Output is being written to …": the id stops before the period
              /Command running in background with ID:\s*([\w-]+)/i.exec(resText) ??
              /Task running in background with ID:\s*([\w-]+)/i.exec(resText);
            // CLIs without task events; with them it's the same id, already counted
            const bgStarted = bgMatch?.[1] ? this.startTask(bgMatch[1], undefined) : null;
            if (bgStarted) events.push(bgStarted);
            if (toolUseId && this.subagents.has(toolUseId)) {
              const isBgAsync = Boolean(bgMatch?.[1]) || /running in the background|async_launched/i.test(resText);
              events.push({
                kind: "subagent",
                id: toolUseId,
                status: block.is_error === true ? "failed" : isBgAsync ? "running" : "done",
                output: clipOutput(resText),
              });
            } else {
              events.push({
                kind: "tool",
                id: toolUseId,
                status: block.is_error === true ? "failed" : "done",
                output: clipOutput(resText),
                ...(parentToolUseId ? { subagent_id: parentToolUseId } : {}),
              });
            }
          }
        }
        break;
      }
      case "control_request": {
        // Tools that need the user: AskUserQuestion (answers go back in updatedInput.answers), and any
        // other tool the permission mode leaves to a prompt, which memento's flags would have allowed.
        const req = isObject(d.request) ? d.request : {};
        const requestId = str(d.request_id);
        if (req.subtype !== "can_use_tool" || !requestId) break;
        const input = isObject(req.input) ? req.input : {};
        const questions = req.tool_name === "AskUserQuestion" && Array.isArray(input.questions) ? input.questions.filter(isObject) : [];
        if (!questions.length) {
          const tool = str(req.tool_name) ?? "工具";
          if (!this.askApprovals || this.allowedTools.has(tool)) {
            this.replies.push(allowTool(requestId, input));
            break;
          }
          this.approvals.push({ requestId, tool, input });
          events.push({
            kind: "question",
            id: `${requestId}:approval`,
            tool,
            header: "需要你批准",
            question: describeToolRequest(tool, input),
            options: [
              { label: APPROVAL_ALLOW },
              { label: `${APPROVAL_ALLOW_ALL} ${tool}`, description: "这次运行里同类操作不再询问" },
              { label: APPROVAL_DENY },
            ],
            is_multi_select: false,
            approval: true,
            status: "waiting",
          });
          break;
        }
        this.asks.push({ requestId, input, questions, answers: {} });
        questions.forEach((q, i) => {
          const options = Array.isArray(q.options) ? q.options.filter(isObject) : [];
          events.push({
            kind: "question",
            id: `${requestId}:${i}`,
            tool: "AskUserQuestion",
            ...(q.header != null ? { header: String(q.header) } : {}),
            question: str(q.question) ?? "请选择或确认下一步操作",
            options: options.map((o) => ({ label: String(o.label ?? ""), ...(o.description != null ? { description: String(o.description) } : {}) })),
            is_multi_select: q.multiSelect === true,
            status: "waiting",
          });
        });
        break;
      }
      case "control_cancel_request": {
        const requestId = str(d.request_id);
        const ap = this.approvals.findIndex((a) => a.requestId === requestId);
        if (ap >= 0) {
          this.approvals.splice(ap, 1);
          events.push({ kind: "question", id: `${requestId}:approval`, status: "answered", answer: "（已取消）" });
        }
        const at = this.asks.findIndex((a) => a.requestId === requestId);
        if (at >= 0) {
          const [ask] = this.asks.splice(at, 1);
          ask!.questions.forEach((_, i) => events.push({ kind: "question", id: `${requestId}:${i}`, status: "answered", answer: "（已取消）" }));
        }
        break;
      }
      case "rate_limit_event": {
        const info = isObject(d.rate_limit_info) ? d.rate_limit_info : {};
        if (info.status === "rejected") this.rejectedLimit = { type: str(info.rateLimitType), resetsAt: num(info.resetsAt) };
        break;
      }
      case "result": {
        this.finished = true;
        this.resultFailed = d.is_error === true;
        this.queuedTurns = num(d.queued_turn_count) ?? 0;
        if (d.session_id != null) this.sessionId = String(d.session_id);
        if (typeof d.result === "string") this.result = appendCappedText("", d.result);
        this.isStillRunning = this.activeBackgroundTasks.size > 0;
        if (d.is_error === true) {
          const message = String(d.result ?? d.subtype ?? "error");
          this.addError(message);
          events.push({ kind: "error", message: clip(message, 400) });
        }
        const usage = isObject(d.usage) ? d.usage : {};
        const input = num(usage.input_tokens);
        const cacheRead = num(usage.cache_read_input_tokens);
        const cacheWrite = num(usage.cache_creation_input_tokens);
        events.push({
          kind: "usage",
          ...(num(d.total_cost_usd) !== undefined ? { cost_usd: d.total_cost_usd } : {}),
          // input_tokens: everything the run's requests read, the cache included; the cache parts separately
          ...(input !== undefined ? { input_tokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0) } : {}),
          ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
          ...(num(usage.output_tokens) !== undefined ? { output_tokens: usage.output_tokens } : {}),
          ...(num(d.duration_ms) !== undefined ? { duration_ms: d.duration_ms } : {}),
          ...(num(d.num_turns) !== undefined ? { turns: d.num_turns } : {}),
        });
        break;
      }
    }
    return events;
  }
}

/** A one-line description of what a Claude Code tool call does. */
export function claudeToolDetail(name: string, input: Json): string {
  const pick = (keys: string[]) => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === "string" && v.trim()) return v;
    }
    return undefined;
  };
  let detail: string | undefined;
  switch (name) {
    case "Bash":
    case "BashOutput":
      detail = pick(["command", "bash_id"]);
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      detail = pick(["file_path", "notebook_path"]);
      break;
    case "Grep":
      detail = [pick(["pattern"]), pick(["path"])].filter((x): x is string => !!x).join("  ");
      break;
    case "Glob":
      detail = pick(["pattern"]);
      break;
    case "WebFetch":
      detail = pick(["url"]);
      break;
    case "WebSearch":
      detail = pick(["query"]);
      break;
    case "Task":
    case "Agent":
      detail = pick(["description", "prompt"]);
      break;
    case "TeamCreate":
    case "TeamDelete":
      detail = pick(["team_name", "description"]);
      break;
    case "SendMessage":
      detail = [pick(["to", "recipient"]), pick(["summary", "message"])].filter((x): x is string => !!x).join("：");
      break;
    case "TodoWrite":
      detail = Array.isArray(input.todos) ? `${input.todos.length} 项待办` : undefined;
      break;
    case "TaskStop":
    case "TaskOutput":
    case "KillShell":
      detail = pick(["task_id", "shell_id", "bash_id"]);
      break;
    case "ToolSearch":
      detail = pick(["query"]);
      break;
    case "Skill":
      detail = [pick(["skill"]), pick(["args"])].filter((x): x is string => !!x).join("  ");
      break;
    case "AskUserQuestion": {
      const q = Array.isArray(input.questions) ? input.questions.find(isObject) : undefined;
      detail = q ? str(q.question) : undefined;
      break;
    }
    case "Monitor":
      detail = pick(["description", "command"]);
      break;
    default:
      detail = undefined;
  }
  if (!detail) detail = toolArgsDetail(input);
  return clip(firstLine(detail ?? ""), 200);
}
