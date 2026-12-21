import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { AgentStreamParser, appendCappedText, cleanSessionId, isObject, type AgentEvent, type Json } from "./common.js";

export class UniversalStreamParser extends AgentStreamParser {
  /** Memento runners emit structured background snapshots; never infer lifecycle from prose. */
  override tracksBackgroundTasks = true;
  private lastText = "";
  private plainText = "";
  /**
   * Whether stdout says which session runs. Not for memento's runners (Antigravity, WorkBuddy): they
   * report it on stderr, and their stdout is the agent's answer and tool output, which can quote anything.
   */
  private readonly sessionFromStdout: boolean;

  constructor(opts: { sessionFromStdout?: boolean } = {}) {
    super();
    this.sessionFromStdout = opts.sessionFromStdout ?? true;
  }
  private lastToolId: string | null = null;
  private toolSeq = 0;

  get finalText(): string | undefined {
    const fromEvents = this.lastText.trim();
    const fromPlain = this.plainText.trim();
    if (fromEvents && fromPlain) {
      if (fromPlain.includes(fromEvents)) return fromPlain;
      if (fromEvents.includes(fromPlain)) return fromEvents;
      return appendCappedText(fromPlain, fromEvents, "\n\n");
    }
    return fromEvents || fromPlain || undefined;
  }

  feed(line: string): AgentEvent[] | null {
    const raw = line.trim();
    if (!raw) {
      return null;
    }

    // A line of its own saying so, not words anywhere in the output (a JSON line's tool output included)
    if (this.sessionFromStdout && !raw.startsWith("{")) {
      const sid = cleanSessionId(/^(?:session|conversation|thread)[ _-]id:\s*(\S+)/i.exec(raw)?.[1]);
      if (sid) this.sessionId = sid;
    }

    // 1. Explicit memento structured event line: {"type":"memento_event","event":{...}}
    if (raw.startsWith("{") && raw.endsWith("}")) {
      try {
        const d = JSON.parse(raw) as Json;
        if (isObject(d)) {
          let consumed = false;
          const cid = typeof d.conversation_id === "string" ? d.conversation_id : typeof d.session_id === "string" ? d.session_id : undefined;
          if (cid) {
            const sid = cleanSessionId(cid);
            if (sid && this.sessionFromStdout) this.sessionId = sid;
            consumed = true;
          }
          if (d.type === "memento_event" && isObject(d.event)) {
            const ev = d.event as AgentEvent;
            if ((ev as { kind?: unknown }).kind === "keepalive") {
              return [];
            }
            if (ev.kind === "text_delta" && typeof ev.text === "string") {
              this.lastText = appendCappedText(this.lastText, ev.text);
            } else if (ev.kind === "text" && typeof ev.text === "string") {
              this.lastText = appendCappedText(this.lastText, ev.text, "\n\n");
            } else if (ev.kind === "session") {
              const sid = cleanSessionId(ev.session_id);
              if (sid) this.sessionId = sid;
              if (typeof ev.model === "string" && ev.model.trim()) this.model = ev.model.trim();
            } else if (ev.kind === "error" && typeof ev.message === "string" && ev.message.trim()) {
              this.addError(ev.message.trim());
            } else if (ev.kind === "background" && Array.isArray(ev.tasks)) {
              this.activeBackgroundTasks.clear();
              for (const t of ev.tasks) {
                if (isObject(t) && typeof t.id === "string" && t.id) this.activeBackgroundTasks.add(t.id);
              }
              this.isStillRunning = this.activeBackgroundTasks.size > 0;
            }
            return [ev];
          }
          if (d.kind === "question" || d.kind === "tool" || d.kind === "subagent" || d.kind === "steer" || d.kind === "text" || d.kind === "thinking") {
            const ev = d as AgentEvent;
            if (ev.kind === "text" && typeof ev.text === "string") {
              this.lastText = appendCappedText(this.lastText, ev.text, "\n\n");
            }
            return [ev];
          }
          if (consumed) return null;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("agent-stream.parseEventLine", err, undefined, { ignoreSyntaxError: true });
      }
    }

    // 2. Action badge pattern emitted by agy_cli / workbuddy: ⚡ [action]
    const toolMatch = /^⚡\s*\[(.*?)\]$/.exec(raw);
    if (toolMatch && toolMatch[1]) {
      const label = toolMatch[1].trim();
      const events: AgentEvent[] = [];
      if (this.lastToolId) {
        events.push({
          kind: "tool",
          id: this.lastToolId,
          status: "done",
        });
      }
      this.lastToolId = `tool_${++this.toolSeq}`;

      let toolName = label;
      let toolDetail = label;
      const colonIdx = label.indexOf(":");
      if (colonIdx > 0 && colonIdx < 30) {
        toolName = label.slice(0, colonIdx).trim();
        toolDetail = label.slice(colonIdx + 1).trim();
        // "Read: Read README.md": the title repeats the tool's name
        if (toolDetail.toLowerCase().startsWith(`${toolName.toLowerCase()} `)) toolDetail = toolDetail.slice(toolName.length + 1).trim();
      }

      events.push({
        kind: "tool",
        id: this.lastToolId,
        name: toolName,
        detail: toolDetail,
        status: "running",
      });
      return events;
    }

    // 3. Question badge: ❓ [question text]
    const qBadge = /^❓\s*\[(.*?)\]$/.exec(raw);
    if (qBadge && qBadge[1]) {
      const qText = qBadge[1].trim();
      return [
        {
          kind: "question",
          id: `q_${++this.toolSeq}`,
          tool: "prompt",
          question: qText,
          status: "waiting",
        },
      ];
    }

    // 4. Interactive CLI confirmation prompt in stdout line: e.g. [y/N], (y/n)
    const ynMatch = /(?:^|\s)(?:\[y\/n\]|\[y\/N\]|\[Y\/n\]|\(y\/n\)|\(Y\/N\)|是否继续\?|确认执行\?)/i.exec(raw);
    if (ynMatch) {
      return [
        {
          kind: "question",
          id: `cli_q_${++this.toolSeq}`,
          tool: "confirm",
          question: raw,
          options: ["y", "n"],
          is_multi_select: false,
          status: "waiting",
        },
      ];
    }

    if (!/^(?:⚡|⏳|⏹️|❓|(?:session|conversation|thread)[ _-]id:)/i.test(raw)) {
      this.plainText = appendCappedText(this.plainText, raw, "\n\n");
    }
    return null;
  }
}
