import {
  AgentStreamParser,
  appendCappedText,
  clip,
  clipOutput,
  decode,
  firstLine,
  isObject,
  mcpResultText,
  num,
  str,
  toolArgsDetail,
  type AgentEvent,
} from "./common.js";

/**
 * Codex passes the API's error body on as the message: `{"type":"error","status":400,"error":{"message":"The
 * 'gpt-6-astra' model is not supported …"}}`. The message inside is what to show.
 */
export function codexErrorText(message: string): string {
  const raw = message.trim();
  if (!raw.startsWith("{")) return message;
  try {
    const body = JSON.parse(raw) as { error?: { message?: unknown }; message?: unknown };
    const inner = body?.error?.message ?? body?.message;
    return typeof inner === "string" && inner.trim() ? inner.trim() : message;
  } catch {
    return message;
  }
}

/** "/bin/zsh -lc 'printf hi > a.txt'" -> "printf hi > a.txt". */
export function codexCommand(raw: string): string {
  let cmd = raw.trim().replace(/^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+/, "");
  if (cmd.length >= 2 && ((cmd.startsWith("'") && cmd.endsWith("'")) || (cmd.startsWith('"') && cmd.endsWith('"')))) {
    cmd = cmd.slice(1, -1);
  }
  return cmd;
}

export class CodexStreamParser extends AgentStreamParser {
  override tracksBackgroundTasks = true;
  private lastError = "";
  private combinedMessages = "";
  private readonly subagents = new Map<string, { name: string; status: "running" | "done" | "failed" }>();
  private readonly snapshots = new Set<string>();
  private readonly pendingSpawns = new Set<string>();
  rootFinished = false;
  sawCommand = false;
  sawDetachedCommand = false;
  onShellLaunch?: (id: string) => void;
  onShellFinish?: (id: string) => void;

  /** A spawn call, a thread and a shell item have different lifetimes. Only real threads
   * belong in the child list. A background snapshot owns just its own set of jobs. */
  private updateBackground(): void {
    this.activeBackgroundTasks.clear();
    for (const id of this.snapshots) this.activeBackgroundTasks.add(id);
    for (const [id, child] of this.subagents) {
      if (child.status === "running") this.activeBackgroundTasks.add(id);
    }
    this.isStillRunning = this.activeBackgroundTasks.size > 0 || this.pendingSpawns.size > 0;
  }

  private childEvent(event: AgentEvent, newTurn = false): AgentEvent[] {
    const id = str(event.id)?.trim();
    if (!id || id === this.sessionId) return [];
    const previous = this.subagents.get(id);
    const state = str(event.status)?.toLowerCase().replace(/_/g, "");
    const status = /^(failed|errored|error|notfound|interrupted|aborted|cancelled|canceled)$/.test(state ?? "")
      ? "failed"
      : /^(done|completed|shutdown|closed)$/.test(state ?? "") ? "done" : "running";
    const name = str(event.name) || previous?.name || `Codex 子智能体 ${id.slice(0, 8)}`;
    // A wait response can duplicate turn/completed. Late tool items and spawn acks cannot revive it.
    if (previous && previous.status !== "running" && !(newTurn && status === "running")) {
      return event.output ? [{ kind: "subagent", id, output: event.output }] : [];
    }
    this.subagents.set(id, { name, status });
    this.updateBackground();
    if (previous?.status === status && previous.name === name && !event.detail && !event.output && !event.role) return [];
    return [{ agent_type: "subagent", ...event, id, name, status }];
  }

  get finalText(): string | undefined {
    return this.combinedMessages.trim() || undefined;
  }

  feed(line: string): AgentEvent[] | null {
    const d = decode(line);
    if (!d) return null;
    if (d.type === "memento_event" && isObject(d.event)) {
      const ev = d.event as AgentEvent;
      if (ev.kind === "subagent" && ev.id != null) return this.childEvent(ev, ev.status === "running");
      if (ev.kind === "background" && Array.isArray(ev.tasks)) {
        this.snapshots.clear();
        for (const task of ev.tasks) {
          if (isObject(task) && typeof task.id === "string" && task.id.trim()) this.snapshots.add(task.id.trim());
        }
        this.updateBackground();
      }
      return [ev];
    }
    const events: AgentEvent[] = [];
    const item = isObject(d.item) ? d.item : undefined;
    switch (d.type) {
      case "thread.started":
        this.sessionId = str(d.thread_id);
        this.model = str(d.model) ?? "";
        if (this.sessionId) events.push({ kind: "session", session_id: this.sessionId });
        break;
      case "item.started":
      case "item.updated":
      case "item.completed": {
        if (!item) break;
        const done = d.type === "item.completed";
        const running = (failed: boolean) => (!done ? "running" : failed ? "failed" : "done");
        const subThreadId = str(d.subagent_thread_id) ?? str(item.subagent_thread_id);
        if (subThreadId && !this.subagents.has(subThreadId)) {
          events.push(...this.childEvent({ kind: "subagent", id: subThreadId, status: "running" }));
        }
        const subTag = subThreadId
          ? { subagent_id: subThreadId, ...(this.subagents.get(subThreadId)?.name ? { subagent_name: this.subagents.get(subThreadId)!.name } : {}) }
          : {};
        switch (item.type) {
          case "agent_message":
            if (done && String(item.text ?? "").trim()) {
              const msg = String(item.text).trim();
              if (subThreadId) {
                events.push({ kind: "subagent", id: subThreadId, output: clipOutput(msg) });
              } else {
                this.combinedMessages = appendCappedText(this.combinedMessages, msg, "\n\n");
                events.push({ kind: "text", text: msg });
              }
            }
            break;
          case "reasoning": {
            const rText = str(item.text) || str(item.summary) || (Array.isArray(item.rawContent) ? item.rawContent.map((c) => isObject(c) ? str(c.text) : "").join("") : "");
            if (rText && rText.trim() && !subThreadId) {
              events.push({ kind: "thinking", text: rText.trim() });
            }
            break;
          }
          case "command_execution": {
            const exit = num(item.exit_code);
            const cmd = str(item.command) ?? "";
            const outText = str(item.aggregated_output) ?? "";
            this.sawCommand = true;
            const toolId = str(item.id);
            const jobId = (subThreadId ?? "") + ":" + (toolId ?? cmd);
            const shell = codexCommand(cmd);
            const detached = /(?:^|[^&\\])&\s*$/.test(shell) || (
              process.platform === "win32" &&
              /(?:^|[;&|]\s*)\s*(?:Start-Process|Start-Job|start\s+\/b)\b/i.test(shell) &&
              !/(?:^|\s)(?:-Wait|\/wait|Wait-Job)\b/i.test(shell)
            );
            if (detached) {
              this.sawDetachedCommand = true;
              if (!done && d.type === "item.started") this.onShellLaunch?.(jobId);
              if (done) this.onShellFinish?.(jobId);
            }
            // Codex's processId is a protocol handle. A shell job pid is only a
            // liveness hint, never a signal target or proof of group ownership.
            if (detached && done && exit === 0) {
              const pid = Number(/(?:^|\n)\s*\[\d+\]\s+(\d+)\s*(?:\n|$)/.exec(outText)?.[1]);
              if (Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && pid !== process.pid) {
                this.backgroundProcessPids.add(pid);
              }
            }
            events.push({
              kind: "tool",
              id: subThreadId && toolId ? `${subThreadId}:${toolId}` : toolId,
              name: "Shell",
              detail: clip(firstLine(codexCommand(cmd)), 200),
              status: running(exit !== undefined && exit !== 0),
              ...(done ? { output: clipOutput(outText) } : {}),
              ...subTag,
            });

            // Interactive confirmation prompt detection in shell output
            const ynMatch = /(?:^|\s)(?:\[y\/n\]|\[y\/N\]|\[Y\/n\]|\(y\/n\)|\(Y\/N\)|是否继续\?|确认执行\?)/i.exec(outText);
            if (!done && ynMatch) {
              const lastLine = outText.trim().split("\n").pop()?.trim() ?? outText;
              events.push({
                kind: "question",
                id: `cmd_q_${toolId ?? Date.now()}`,
                tool: "confirm",
                question: clip(lastLine, 200),
                options: ["y", "n"],
                is_multi_select: false,
                status: "waiting",
              });
            } else if (done && ynMatch && toolId) {
              events.push({
                kind: "question",
                id: `cmd_q_${toolId}`,
                status: "answered",
              });
            }
            break;
          }
          case "file_change": {
            const changes = Array.isArray(item.changes) ? item.changes.filter(isObject) : [];
            const rawId = str(item.id);
            events.push({
              kind: "tool",
              id: subThreadId && rawId ? `${subThreadId}:${rawId}` : rawId,
              name: "Edit",
              detail: clip(
                changes
                  .map((c) => str(c.path) ?? "")
                  .filter(Boolean)
                  .join(", "),
                200,
              ),
              status: running(item.status === "failed"),
              ...subTag,
            });
            break;
          }
          case "mcp_tool_call": {
            const toolName = str(item.tool) ?? "";
            const serverName = str(item.server) ?? "";
            const fullName = [serverName, toolName].filter(Boolean).join(".");
            const args = isObject(item.arguments)
              ? item.arguments
              : isObject(item.input)
              ? item.input
              : typeof item.arguments === "string"
              ? decode(item.arguments) ?? {}
              : {};
            const isQuestion =
              !subThreadId &&
              (/^(?:ask_question|AskFollowupQuestion|request_user_input|confirm|prompt)$/i.test(toolName) ||
                /question|confirm/i.test(toolName));
            const rawId = str(item.id);

            events.push({
              kind: "tool",
              id: subThreadId && rawId ? `${subThreadId}:${rawId}` : rawId,
              name: fullName || "tool",
              detail: isQuestion ? clip(str(args.question) || str(args.prompt) || "", 200) : toolArgsDetail(args),
              status: running(item.status === "failed"),
              ...(done && item.result != null ? { output: clipOutput(mcpResultText(item.result)) } : {}),
              ...subTag,
            });

            if (isQuestion) {
              const qId = str(item.id) ?? `mcp_q_${Date.now()}`;
              if (!done) {
                const qText = str(args.question) || str(args.prompt) || str(args.message) || "请选择或确认下一步操作";
                const qOptions = Array.isArray(args.options) ? args.options : undefined;
                events.push({
                  kind: "question",
                  id: qId,
                  tool: toolName,
                  question: qText,
                  options: qOptions,
                  is_multi_select: Boolean(args.is_multi_select || args.multiple),
                  status: "waiting",
                });
              } else {
                events.push({
                  kind: "question",
                  id: qId,
                  status: "answered",
                  answer: clip(str(item.result) ?? "", 200),
                });
              }
            }
            break;
          }
          case "web_search": {
            const rawId = str(item.id);
            events.push({
              kind: "tool",
              id: subThreadId && rawId ? `${subThreadId}:${rawId}` : rawId,
              name: "WebSearch",
              detail: clip(str(item.query) ?? "", 200),
              status: done ? "done" : "running",
              ...subTag,
            });
            break;
          }
          case "collab_agent_tool_call": {
            const collabTool = str(item.tool) ?? "collab_agent_tool_call";
            const promptText = str(item.prompt) ?? "";
            const receivers = Array.isArray(item.receiver_thread_ids)
              ? item.receiver_thread_ids.map((x) => str(x)).filter((x): x is string => Boolean(x))
              : [];
            const states = isObject(item.agents_states) ? item.agents_states : {};
            const failed = item.status === "failed";
            const spawning = /^spawn/i.test(collabTool);
            const callId = str(item.id);
            if (spawning && callId) {
              if (done || failed || receivers.length || Object.keys(states).length) this.pendingSpawns.delete(callId);
              else this.pendingSpawns.add(callId);
              this.updateBackground();
            }
            if (!spawning || (failed && !receivers.length)) {
              const normalizedName =
                /^wait/i.test(collabTool)
                  ? "wait_agent"
                  : /^send/i.test(collabTool)
                  ? "send_input"
                  : /^close/i.test(collabTool)
                  ? "close_agent"
                  : collabTool;
              const targetSummary = receivers.map((rid) => this.subagents.get(rid)?.name || rid.slice(0, 8)).join("、");
              events.push({
                kind: "tool",
                id: str(item.id),
                name: normalizedName,
                detail: clip([targetSummary, firstLine(promptText)].filter(Boolean).join("："), 200),
                status: running(failed),
                ...subTag,
              });
            }
            for (const rid of new Set([...receivers, ...Object.keys(states)])) {
              const state = isObject(states[rid]) ? states[rid] : {};
              const closing = done && !failed && /^close/i.test(collabTool);
              const status = spawning && failed ? "failed" : closing ? "done" : str(state.status);
              if (!status && !spawning) continue;
              const msg = str(state.message);
              events.push(...this.childEvent({
                kind: "subagent",
                id: rid,
                status: status ?? "running",
                ...(spawning && promptText ? { detail: clip(firstLine(promptText), 200) } : {}),
                ...(msg ? { output: clipOutput(msg) } : {}),
              }, done && /^(send|resume)/i.test(collabTool)));
            }
            break;
          }
          case "error":
            if (done) {
              const message = str(item.message) ?? "error";
              this.addError(message);
              events.push({ kind: "error", message: clip(message, 400) });
            }
            break;
        }
        break;
      }
      case "turn.completed": {
        this.rootFinished = true;
        const usage = isObject(d.usage) ? d.usage : {};
        events.push({
          kind: "usage",
          ...(num(usage.input_tokens) !== undefined ? { input_tokens: usage.input_tokens } : {}),
          ...(num(usage.output_tokens) !== undefined ? { output_tokens: usage.output_tokens } : {}),
        });
        break;
      }
      case "turn.failed":
      case "error": {
        const message = codexErrorText(String((isObject(d.error) ? d.error.message : undefined) ?? d.message ?? "error"));
        // Codex sends the same failure as an error and then as turn.failed
        if (message === this.lastError) break;
        this.lastError = message;
        this.addError(message);
        events.push({ kind: "error", message: clip(message, 400) });
        break;
      }
    }
    return events;
  }
}
