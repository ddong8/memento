import { isSubagentLaunch, subagentMessage } from "./agy-subagent.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export function unwrapTranscriptArgs(raw: unknown): Json {
  let obj: Json = {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isObject(parsed)) obj = parsed;
    } catch {
      return {};
    }
  } else if (isObject(raw)) {
    obj = { ...raw };
  }
  // Antigravity transcript.jsonl often stores tool arg values as JSON-encoded strings (e.g. "\"kubectl ...\"").
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const inner = JSON.parse(v) as unknown;
        if (typeof inner === "string") obj[k] = inner;
      } catch (err) {
        logDaemonDiagIfUnexpected("agent-stream.unwrapJsonArg", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }
  return obj;
}

export const AGY_BG_STARTED =
  /^(?:\s*(?:Created|Completed) At:[^\n]*\n)*\s*(?:Tool is running as a background task with task id|Command running in background with ID|Task running in background with ID):\s*((?:[\w-]+\/)?task-\d+)/i;

export const AGY_SERVER_RESTART_NOTICE =
  /All your subagents and background tasks have been stopped due to server restart/i;

const STILL_RUNNING =
  /^(?:Background (?:command|task) is still running\b|Task ["']?[^"'\n]+["']? is still running\b|Status:\s*RUNNING\b)/i;
const FAILED = /was cancel(?:l)?ed|timer cancel(?:l)?ed|status:\s*(?:cancelled|canceled|failed|error)\b|failed with result|command exited with code -?[1-9]\d*\b|tool execution was cancel(?:l)?ed|task "[^"]+" cancel(?:l)?ed/i;
const DONE = /finished with result|command exited with code|timer fired|status:\s*done\b|\btask finished\b/i;

export function extractSystemMessageSender(content: string): string | undefined {
  return /(?:^|\s)sender=([^\s\]]+)/.exec(content)?.[1];
}

export function normalizeTimerCondition(raw: unknown): string | undefined {
  const cond = String(raw ?? "").trim();
  if (!cond || cond.toLowerCase() === "never") return undefined;
  return cond;
}

/**
 * Antigravity `schedule` one-shot timers with `TimerCondition` ("any" or a sender ID) are cancelled
 * silently inside `agy` whenever a matching `<SYSTEM_MESSAGE>` arrives (including progress notices),
 * without writing a terminal record for the timer itself to `transcript.jsonl`.
 */
export function matchesTimerCondition(condition: string | undefined, sender: string | undefined, timerId: string): boolean {
  if (!condition || !sender || sender.toLowerCase() === "system") return false;
  if (sameBackgroundTask(timerId, sender)) return false;
  if (condition.toLowerCase() === "any") return true;
  return sameBackgroundTask(condition, sender);
}

export function hasBackgroundEndMarker(content: string): boolean {
  return FAILED.test(content) || DONE.test(content);
}

export function parseBackgroundStart(content: string): { fullId: string; shortId: string; description?: string } | null {
  const m = AGY_BG_STARTED.exec(content);
  if (!m?.[1]) return null;
  const fullId = m[1].trim();
  const shortId = fullId.split("/").pop()!;
  const description = /(?:^|\n)Task Description:\s*(.+)/i.exec(content)?.[1]?.trim() || undefined;
  return { fullId, shortId, description };
}

/** Full task ids carry a conversation prefix. A short id is valid only as a whole token. */
export function sameBackgroundTask(id: string, target: string): boolean {
  return id === target || (!target.includes("/") && id.endsWith("/" + target))
    || (!id.includes("/") && target.endsWith("/" + id));
}

/** Only accept terminal records from the task itself or an explicit tool result.
 * Progress notices also have sender=, and output can quote ids belonging to other runs. */
export function backgroundEnd(content: string, id: string, system: boolean): "done" | "failed" | undefined {
  if (!content || content.includes("File Path: `") || content.includes("The following changes were made by the ")) return;
  const sender = system ? /(?:^|\s)sender=([^\s\]]+)/.exec(content)?.[1] : undefined;
  if (sender) {
    if (!sameBackgroundTask(id, sender)) return;
    const body = (/\bcontent=([\s\S]*)/i.exec(content)?.[1] ?? content).replace(/<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
    if (STILL_RUNNING.test(body)) return;
    if (FAILED.test(body)) return "failed";
    if (DONE.test(body)) return "done";
    // Real Antigravity one-shot schedule timers deliver only their prompt text in `content=`
    // without a "Timer fired" or "finished with result" wrapper.
    return body ? "done" : undefined;
  }
  // A manage_task result can list several ids with different statuses. Only
  // consider the text for this id, never a later task's terminal marker.
  const ids = [...content.matchAll(/(?:[\w-]+\/)?\btask-\d+\b/g)];
  const index = ids.findIndex(match => sameBackgroundTask(id, match[0]));
  if (index < 0) return;
  const next = ids.slice(index + 1).find(match => !sameBackgroundTask(id, match[0]));
  if (index > 0 || next) content = content.slice(ids[index]!.index, next?.index);
  if (FAILED.test(content)) return "failed";
  if (DONE.test(content)) return "done";
}

const SUBAGENT_STARTED = /(?:["']?conversationId["']?\s*[:=]\s*["']?([0-9a-fA-F-]{8,64})|Subagent\s+([0-9a-fA-F-]{8,64})\s+is running|Conversation ID:\s*([0-9a-fA-F-]{8,64}))/i;

export interface BackgroundDelta {
  started?: { fullId: string; shortId: string; description?: string };
  ended: Map<string, "done" | "failed">;
}

/** One transition function for live CLI output and historical transcript replay. */
export class AgyBackgroundState {
  readonly commands = new Map<string, string>();
  readonly children = new Set<string>();
  readonly replies = new Set<string>();
  private readonly ended = new Set<string>();
  private readonly commandSteps = new Map<string, number>();
  private readonly timerConditions = new Map<string, string>();
  private readonly pendingTimerConditions: Array<string | undefined> = [];
  private pendingSubagents = 0;

  private finishChild(id: string): void {
    this.children.delete(id);
    this.replies.delete(id);
    this.ended.add(id);
  }

  openIds(childEnded?: (id: string) => boolean): string[] {
    if (childEnded) {
      for (const id of this.replies) if (childEnded(id)) this.finishChild(id);
    }
    return [...this.commands.keys(), ...this.children];
  }

  feed(step: Json, since: number, parentId?: string): BackgroundDelta {
    const delta: BackgroundDelta = { ended: new Map() };
    const type = String(step.type ?? "").toUpperCase();
    const status = String(step.status ?? "").toUpperCase();
    const content = typeof step.content === "string" ? step.content : "";
    // Timestamps are whole seconds.
    if (Date.parse(String(step.created_at ?? "")) < since - 1000) return delta;
    if (type === "GENERIC" && status === "RUNNING" && content.startsWith("Created At:")) {
      const start = parseBackgroundStart(content);
      if (start) {
        const isTimer = Boolean(start.description && /^Timer:/i.test(start.description));
        const pendingCond = isTimer ? this.pendingTimerConditions.shift() : undefined;
        // A later launch can reuse the same job number in the same transcript.
        if (!this.commands.has(start.fullId)) {
          this.commands.set(start.fullId, start.shortId);
          if (typeof step.step_index === "number") this.commandSteps.set(start.fullId, step.step_index);
          if (pendingCond) this.timerConditions.set(start.fullId, pendingCond);
          delta.started = start;
        }
        return delta;
      }
    }
    if (type === "GENERIC" && isSubagentLaunch(content, this.pendingSubagents > 0)) {
      const match = SUBAGENT_STARTED.exec(content);
      const id = match?.[1] ?? match?.[2] ?? match?.[3];
      if (id && id !== parentId && !this.ended.has(id) && !this.children.has(id)) {
        this.children.add(id);
        if (this.pendingSubagents > 0) this.pendingSubagents--;
      }
      return delta;
    }
    const finish = (id: string, result: "done" | "failed") => {
      const launched = this.commandSteps.get(id);
      if (typeof step.step_index === "number" && launched !== undefined && step.step_index < launched) return;
      if (!this.commands.delete(id)) return;
      this.commandSteps.delete(id);
      this.timerConditions.delete(id);
      delta.ended.set(id, result);
    };
    const cancelConditionalTimers = (sender: string | undefined) => {
      if (!sender || sender.toLowerCase() === "system" || this.timerConditions.size === 0) return;
      for (const [id, cond] of [...this.timerConditions]) {
        if (matchesTimerCondition(cond, sender, id)) {
          finish(id, "done");
        }
      }
    };
    if (type === "PLANNER_RESPONSE") {
      // Unmatched schedule calls from an earlier turn never bleed into a later turn's timers.
      this.pendingTimerConditions.length = 0;
    }
    for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
      if (!isObject(call)) continue;
      if (call.name === "invoke_subagent") {
        this.pendingSubagents++;
        continue;
      }
      if (call.name === "schedule") {
        const args = unwrapTranscriptArgs(call.args);
        const isCron = Boolean(String(args.CronExpression ?? "").trim());
        const isDaemon = args.IsDaemon === true || String(args.IsDaemon ?? "").toLowerCase() === "true";
        if (!isCron && !isDaemon) {
          this.pendingTimerConditions.push(normalizeTimerCondition(args.TimerCondition));
        }
        continue;
      }
      if (call.name !== "manage_task" && call.name !== "manage_subagents") continue;
      const args = unwrapTranscriptArgs(call.args);
      const action = String(args.Action ?? "").toLowerCase();
      if (call.name === "manage_subagents") {
        if (action === "kill_all") {
          for (const id of this.children) this.finishChild(id);
        } else if (action === "kill" && Array.isArray(args.ConversationIds)) {
          for (const id of args.ConversationIds) if (typeof id === "string") this.finishChild(id);
        }
      } else if (["kill", "stop", "cancel"].includes(action)) {
        const target = String(args.TaskId ?? "").trim();
        for (const id of this.commands.keys()) if (sameBackgroundTask(id, target)) finish(id, "failed");
      }
    }
    if (type === "SYSTEM_MESSAGE") {
      const sender = extractSystemMessageSender(content);
      if (sender?.toLowerCase() === "system" && AGY_SERVER_RESTART_NOTICE.test(content)) {
        for (const id of [...this.commands.keys()]) finish(id, "failed");
        for (const id of [...this.children]) this.finishChild(id);
        this.pendingTimerConditions.length = 0;
        return delta;
      }
      const message = subagentMessage(content);
      if (message && this.children.has(message.sender)) {
        if (message.status) this.finishChild(message.sender);
        else this.replies.add(message.sender);
        cancelConditionalTimers(message.sender);
        return delta;
      }
    }
    if (type !== "GENERIC" && type !== "SYSTEM_MESSAGE") return delta;
    if (type === "GENERIC" && typeof step.step_index === "number" && /^(?:CANCELLED|CANCELED|FAILED|ERROR)$/.test(status)) {
      for (const [id, index] of this.commandSteps) if (index === step.step_index) finish(id, "failed");
    }
    for (const id of [...this.commands.keys()]) {
      const result = backgroundEnd(content, id, type === "SYSTEM_MESSAGE");
      if (result) finish(id, result);
    }
    if (type === "SYSTEM_MESSAGE") {
      cancelConditionalTimers(extractSystemMessageSender(content));
    }
    return delta;
  }
}
