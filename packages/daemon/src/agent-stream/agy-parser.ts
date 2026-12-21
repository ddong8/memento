import { AgyBackgroundState, unwrapTranscriptArgs } from "../agy-background.js";
import {
  AgentStreamParser,
  appendCappedText,
  clip,
  clipOutput,
  decode,
  isObject,
  num,
  str,
  toolArgsDetail,
  type AgentEvent,
  type Json,
} from "./common.js";

/** What an Antigravity tool call works on (the file, the command, the query), for its row in the timeline. */
export function agyToolDetail(name: string, a: Json): string {
  const first = (...keys: string[]): string => {
    for (const k of keys) {
      const v = a[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number") return String(v);
    }
    return "";
  };
  const join2 = (x: string, y: string, sep = "  ") => [x, y].filter(Boolean).join(sep);
  let d = "";
  switch (name) {
    case "run_command":
      d = first("CommandLine", "Command");
      break;
    case "command_status":
      d = first("CommandId");
      break;
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item": {
      d = first("Path", "AbsolutePath", "File", "TargetFile");
      const from = first("StartLine");
      const to = first("EndLine");
      if (d && from) d += to ? `:${from}-${to}` : `:${from}`;
      break;
    }
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "write_file":
    case "write_to_file":
      d = first("Path", "TargetFile", "AbsolutePath", "File");
      break;
    case "list_dir":
      d = first("DirectoryPath", "Path");
      break;
    case "grep_search":
    case "codebase_search":
      d = join2(first("Query", "Pattern"), first("SearchPath", "SearchDirectory", "Path"));
      break;
    case "find_by_name":
      d = join2(first("Pattern"), first("SearchDirectory", "SearchPath"));
      break;
    case "search_web":
      d = first("query", "Query");
      break;
    case "read_url_content":
    case "view_content_chunk":
      d = first("Url", "url", "DocumentId");
      break;
    case "manage_task":
      d = join2(first("Action"), first("TaskId"), " ");
      break;
    case "schedule": {
      const secs = first("DurationSeconds");
      d = join2(secs ? `${secs}s 后` : "", first("Prompt"), "：");
      break;
    }
    case "invoke_subagent":
      d = join2(first("Role", "TypeName"), first("Prompt"), "：");
      break;
    case "define_subagent":
      d = join2(first("Name"), first("Description"), "：");
      break;
    case "swarm":
      d = join2([first("action"), first("name")].filter(Boolean).join(" "), first("brief", "title"), "：");
      break;
    case "run_workflow":
      d = first("Description", "ScriptPath");
      break;
    case "send_message":
      d = join2(first("Recipient"), first("Message"), "：");
      break;
    case "manage_subagents":
      d = first("toolSummary", "Action");
      break;
  }
  if (!d) d = first("toolSummary", "toolAction");
  if (!d) d = toolArgsDetail(a);
  return Array.from(d.split("\n")[0]!.replace(/^["']+|["']+$/g, "")).slice(0, 200).join("");
}

/** A tool step's result as the timeline shows it: without the timestamps and the reminder Antigravity adds for the model. */
export function agyToolOutput(content: string): string {
  return clipOutput(
    content
      .replace(/^(?:Created At|Completed At):[^\n]*\n/gm, "")
      .replace(/\s*If relevant, proactively run terminal commands to execute this code for the USER\. Don't ask for permission\./g, ""),
  );
}

/**
 * Google's own Antigravity CLI in print mode: `agy -p … --output-format stream-json`, used where the
 * Antigravity app isn't running (a server without a desktop). Events, per
 * https://antigravity.google/docs/cli/headless:
 *   {"event":"init","conversation_id":…}
 *   {"event":"step_update","step_update":{step_index, state: ACTIVE|DONE, step_type: agent_response|tool|…,
 *     text_delta?, tool_name?, tool_info?: {name, parameters, output, error?: {type, message}}, subagent_info?}}
 *   {"event":"result","result":{conversation_id, status: SUCCESS|ERROR|…, response, error?, duration_seconds, num_turns, usage}}
 */
export class AgyCliStreamParser extends AgentStreamParser {
  private combinedMessages = "";
  /** agent_response text so far, by step. */
  private deltas = new Map<number, string>();
  private response = "";
  /** Step indices whose reply text has already been emitted (via stdout or transcript side-channel). */
  private emittedTextSteps = new Set<number>();
  /** Step indices whose thinking block has already been emitted from the transcript. */
  private emittedThinkingSteps = new Set<number>();
  /** Step indices whose tool call moved to a background task (prevents stdout ACTIVE from reverting status to running). */
  private backgroundedSteps = new Set<number>();
  /** Step indices whose tool row has already been emitted via stdout stream-json. */
  private stdoutEmittedTools = new Set<number>();
  /** Step indices whose tool row has already finished (DONE) via stdout stream-json. */
  private stdoutDoneTools = new Set<number>();
  /** Deduplication keys `${step_index}:${status}` for transcript lines already ingested. */
  private seenTranscriptKeys = new Set<string>();
  /** Pending tool calls announced in PLANNER_RESPONSE.tool_calls, matched once per GENERIC step_index. */
  private pendingTools: Array<{ name: string; args: Json }> = [];
  /** Tool metadata already bound to a specific transcript step_index (prevents double-shift on RUNNING -> DONE). */
  private stepTools = new Map<number, { name: string; args: Json }>();
  /** Keep the final snapshot for task outcome calculation instead of rereading the entire transcript. */
  readonly background = new AgyBackgroundState();
  readonly activeBackgroundTaskIds = this.background.commands;
  private readonly backgroundSteps = new Map<string, number>();
  transcriptOpenIds?: string[];
  /** Descriptions of open background tasks observed from transcript. */
  private readonly bgDescriptions = new Map<string, string>();

  private backgroundSnapshotEvent(): AgentEvent {
    return {
      kind: "background",
      tasks: [...this.activeBackgroundTaskIds.entries()].map(([fullId, shortId]) => ({
        id: shortId,
        description: this.bgDescriptions.get(fullId) || `后台任务 ${shortId}`,
      })),
    };
  }

  get finalText(): string | undefined {
    return this.response.trim() || this.combinedMessages.trim() || undefined;
  }

  private session(id: unknown): AgentEvent[] {
    const sid = str(id)?.trim();
    if (!sid || sid === this.sessionId) return [];
    this.sessionId = sid;
    return [{ kind: "session", session_id: sid }];
  }

  /**
   * Ingests a step written to ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl.
   *
   * Google's `agy --output-format stream-json` serializes step_update lines strictly in step_index order,
   * so any backgrounded `run_command` (which stays ACTIVE until it exits) head-of-line blocks ALL later
   * steps — including the assistant's completed reply and subsequent tool calls — from being flushed to
   * stdout. Reading the live transcript delivers background transitions, thinking, blocked tool steps and
   * completed replies within ~400 ms, while deduplicating cleanly when stdout eventually flushes them.
   */
  feedTranscriptStep(step: Json, runStartedAt = 0): AgentEvent[] {
    const events: AgentEvent[] = [];
    const index = num(step.step_index);
    const statusRaw = str(step.status)?.toUpperCase() ?? "";
    const key = `${index}:${statusRaw}`;
    const createdAt = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
    if (runStartedAt > 0 && Number.isFinite(createdAt) && createdAt < runStartedAt - 1000) return [];
    const { started, ended } = this.background.feed(step, runStartedAt, this.sessionId);
    for (const [id, result] of ended) {
      this.activeBackgroundTasks.delete(id);
      this.bgDescriptions.delete(id);
      const stepIndex = this.backgroundSteps.get(id);
      if (stepIndex !== undefined) {
        this.backgroundedSteps.delete(stepIndex);
        this.backgroundSteps.delete(id);
        if (!this.stdoutDoneTools.has(stepIndex)) {
          this.stdoutDoneTools.add(stepIndex);
          events.push({ kind: "tool", id: `agy_step_${stepIndex}`, status: result });
        }
      }
    }
    if (ended.size > 0) events.push(this.backgroundSnapshotEvent());
    if (started) this.activeBackgroundTasks.add(started.fullId);
    if (index === undefined || (!started && this.seenTranscriptKeys.has(key))) return events;
    this.seenTranscriptKeys.add(key);
    const type = str(step.type)?.toUpperCase() ?? "";
    const source = str(step.source)?.toUpperCase() ?? "";
    const content = typeof step.content === "string" ? step.content : "";

    if (type === "PLANNER_RESPONSE" && source === "MODEL") {
      const thinking = typeof step.thinking === "string" ? step.thinking.trim() : "";
      if (thinking && !this.emittedThinkingSteps.has(index)) {
        this.emittedThinkingSteps.add(index);
        events.push({ kind: "thinking", text: `${thinking}\n\n` });
      }
      if (Array.isArray(step.tool_calls)) {
        for (const rawCall of step.tool_calls) {
          if (!isObject(rawCall)) continue;
          const name = str(rawCall.name)?.trim() || "tool";
          this.pendingTools.push({ name, args: unwrapTranscriptArgs(rawCall.args) });
        }
      }
      if (statusRaw === "DONE" && content.trim() && !this.emittedTextSteps.has(index)) {
        this.emittedTextSteps.add(index);
        this.deltas.delete(index);
        this.combinedMessages = appendCappedText(this.combinedMessages, content.trim(), "\n\n");
        events.push({ kind: "text", text: content.trim() });
      }
      return events;
    }

    if (type === "GENERIC") {
      let tc = this.stepTools.get(index);
      if (!tc && this.pendingTools.length > 0) {
        tc = this.pendingTools.shift();
        if (tc) this.stepTools.set(index, tc);
      }
      if (started) {
        const { fullId, shortId } = started;
        this.backgroundSteps.set(fullId, index);
        if (!this.stdoutDoneTools.has(index)) this.backgroundedSteps.add(index);
        const desc = /Task Description:\s*(.+)/i.exec(content)?.[1]?.trim();
        const name = tc?.name || "run_command";
        const detail = tc ? agyToolDetail(name, tc.args) : desc ? clip(desc, 200) : shortId;
        this.bgDescriptions.set(fullId, detail || desc || shortId);
        events.push({
          kind: "tool",
          id: `agy_step_${index}`,
          name,
          detail,
          status: "background",
          output: `已转入后台持续运行（${shortId}），完成后将自动通知智能体继续。\n${agyToolOutput(content)}`,
        });
        events.push(this.backgroundSnapshotEvent());
        return events;
      }

      // While stdout is head-of-line blocked behind an earlier backgrounded step, surface later completed
      // tool steps directly from the transcript so the timeline keeps moving live.
      if (
        this.backgroundedSteps.size > 0 &&
        !this.stdoutDoneTools.has(index) &&
        !this.stdoutEmittedTools.has(index) &&
        (statusRaw === "DONE" || statusRaw === "ERROR" || statusRaw === "FAILED")
      ) {
        const name = tc?.name || "tool";
        const detail = tc ? agyToolDetail(name, tc.args) : "";
        events.push({
          kind: "tool",
          id: `agy_step_${index}`,
          name,
          detail,
          status: statusRaw === "ERROR" || statusRaw === "FAILED" ? "failed" : "done",
          ...(content.trim() ? { output: agyToolOutput(content) } : {}),
        });
      }
      return events;
    }
    return events;
  }

  feed(line: string): AgentEvent[] | null {
    const d = decode(line);
    if (!d || typeof d.event !== "string") return null;
    const events: AgentEvent[] = [];
    if (d.event === "init") {
      if (isObject(d.init)) this.model = str(d.init.model)?.trim() ?? "";
      return this.session(d.conversation_id);
    }
    if (d.event === "step_update" && isObject(d.step_update)) {
      const u = d.step_update;
      events.push(...this.session(u.conversation_id));
      const index = num(u.step_index) ?? -1;
      const done = u.state === "DONE";
      if (u.step_type === "agent_response") {
        const text = appendCappedText(this.deltas.get(index) ?? "", str(u.text_delta) ?? "");
        this.deltas.set(index, text);
        if (done) {
          this.deltas.delete(index);
          if (text.trim() && !this.emittedTextSteps.has(index)) {
            this.emittedTextSteps.add(index);
            this.combinedMessages = appendCappedText(this.combinedMessages, text.trim(), "\n\n");
            events.push({ kind: "text", text: text.trim() });
          }
        }
      } else if (u.step_type === "tool" || isObject(u.tool_info)) {
        const info = isObject(u.tool_info) ? u.tool_info : {};
        const name = str(info.name) || str(u.tool_name) || "tool";
        const failure = isObject(info.error) ? str(info.error.message) || str(info.error.type) || "failed" : undefined;
        const output = [str(info.output) ?? "", failure ?? ""].filter((t) => t.trim()).join("\n");
        this.stdoutEmittedTools.add(index);
        if (done) {
          this.stdoutDoneTools.add(index);
          this.backgroundedSteps.delete(index);
        }
        // Never flip a step already marked backgrounded by the transcript side-channel back to "running"
        if (!done && this.backgroundedSteps.has(index)) return events;
        events.push({
          kind: "tool",
          id: `agy_step_${index}`,
          name,
          detail: agyToolDetail(name, isObject(info.parameters) ? info.parameters : {}),
          status: !done ? "running" : failure ? "failed" : "done",
          ...(done && output ? { output: agyToolOutput(output) } : {}),
        });
      } else if (isObject(u.subagent_info)) {
        const subs = (Array.isArray(u.subagent_info.subagents) ? u.subagent_info.subagents : []).filter(isObject);
        const roles = subs.map((a) => str(a.role) || str(a.type_name) || "").filter(Boolean);
        events.push({ kind: "tool", id: `agy_step_${index}`, name: "invoke_subagent", detail: clip(roles.join("、"), 200), status: done ? "done" : "running" });
        subs.forEach((a, subIdx) => {
          const cid = str(a.conversation_id) || str(a.id) || `agy_sub_${index}_${subIdx}`;
          const role = str(a.role) || str(a.type_name) || "Subagent";
          const st = str(a.status)?.toUpperCase();
          const status = st === "ERROR" || st === "FAILED" ? "failed" : done || st === "DONE" || st === "COMPLETED" ? "done" : "running";
          events.push({
            kind: "subagent",
            id: cid,
            name: clip(role, 80),
            role: clip(str(a.type_name) || role, 60),
            agent_type: "subagent",
            status,
          });
        });
      }
      return events;
    }
    if (d.event === "result" && isObject(d.result)) {
      const r = d.result;
      events.push(...this.session(r.conversation_id));
      const response = str(r.response)?.trim();
      if (response) this.response = appendCappedText("", response);
      const error = str(r.error)?.trim();
      if (r.status !== "SUCCESS" && error) {
        this.addError(error);
        events.push({ kind: "error", message: clip(error, 2000) });
      }
      const usage = isObject(r.usage) ? r.usage : {};
      const seconds = num(r.duration_seconds);
      // input_tokens already counts the cache reads (input + output = total in the docs' examples), as for Claude
      const counts: Record<string, number | undefined> = {
        input_tokens: num(usage.input_tokens),
        cache_read_tokens: num(usage.cache_read_tokens),
        output_tokens: num(usage.output_tokens),
        duration_ms: seconds !== undefined ? Math.round(seconds * 1000) : undefined,
        turns: num(r.num_turns),
      };
      events.push({ kind: "usage", ...Object.fromEntries(Object.entries(counts).filter(([, v]) => v !== undefined)) });
      return events;
    }
    return events;
  }
}
