import { clipOutput, type AgentEvent } from "./common.js";

const MAX_THINKING_CHARS = 60_000;

function capMergedText(text: string, max = MAX_THINKING_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.2);
  const tail = max - head;
  return `${text.slice(0, head)}\n… 省略 ${text.length - max} 字 …\n${text.slice(-tail)}`;
}

const outputLength = (row: AgentEvent) => (typeof row.output === "string" ? row.output.length : 0);

/**
 * Tool events arrive as "running" and then again as "done"; the timeline keeps
 * one row per tool, updated in place. Consecutive streaming `thinking` / `text_delta`
 * chunks are merged into the trailing row so token-by-token reasoning cannot exhaust
 * the row budget and crowd out questions or tool calls.
 *
 * A long run keeps its latest steps: once the log is full the oldest non-running
 * thinking/text/tool rows make room (never evicting waiting questions or running
 * tools/subagents), and once the outputs add up to more than outputBudget characters
 * the oldest ones are cut down to their first lines.
 */
export class AgentEventLog {
  private rows: AgentEvent[] = [];
  private readonly toolIndex = new Map<string, number>();
  private readonly questionIndex = new Map<string, number>();
  private readonly subagentIndex = new Map<string, number>();
  private outputChars = 0;
  /** Rows let go to make room. */
  dropped = 0;

  constructor(
    private readonly limit = 800,
    private readonly outputBudget = 400_000,
  ) {}

  get events(): readonly AgentEvent[] {
    return this.rows;
  }

  /** Adds or merges the event; returns the merged row (what to send live). */
  add(event: AgentEvent): AgentEvent {
    const isTool = event.kind === "tool" && event.id != null;
    const isQuestion = event.kind === "question" && event.id != null;
    const isSubagent = event.kind === "subagent" && event.id != null;
    const id = isTool || isQuestion || isSubagent ? String(event.id) : undefined;
    const at = isTool
      ? this.toolIndex.get(id!)
      : isQuestion
      ? this.questionIndex.get(id!)
      : isSubagent
      ? this.subagentIndex.get(id!)
      : undefined;

    if (at !== undefined) {
      const before = this.rows[at]!;
      const merged = { ...before, ...event };
      this.rows[at] = merged;
      this.outputChars += outputLength(merged) - outputLength(before);
      this.trimOutputs();
      return merged;
    }

    const now = new Date().toISOString();
    // Merge consecutive token-level thinking / text_delta chunks into the trailing row of the same kind
    // so streaming reasoning doesn't consume all slots; still return the incremental event for live streaming.
    if ((event.kind === "thinking" || event.kind === "text_delta") && event.id == null && typeof event.text === "string") {
      const prev = this.rows[this.rows.length - 1];
      if (prev && prev.kind === event.kind && prev.id == null && prev.subagent_id === event.subagent_id) {
        const prevText = typeof prev.text === "string" ? prev.text : "";
        const mergedText = capMergedText(prevText + event.text, MAX_THINKING_CHARS);
        this.rows[this.rows.length - 1] = { ...prev, text: mergedText, at: now };
        return { ...event, at: now };
      }
      const cappedEvent = event.text.length > MAX_THINKING_CHARS ? { ...event, text: capMergedText(event.text, MAX_THINKING_CHARS) } : event;
      const row = { ...cappedEvent, at: now };
      if (this.rows.length >= this.limit && !this.makeRoom()) return { ...event, at: now };
      this.rows.push(row);
      return { ...event, at: now };
    }

    const row = { ...event, at: now };
    if (this.rows.length >= this.limit && !this.makeRoom()) return row;
    if (isTool) this.toolIndex.set(id!, this.rows.length);
    if (isQuestion) this.questionIndex.set(id!, this.rows.length);
    if (isSubagent) this.subagentIndex.set(id!, this.rows.length);
    this.rows.push(row);
    this.outputChars += outputLength(row);
    this.trimOutputs();
    return row;
  }

  /**
   * Lets go of the oldest evictable rows (a tenth of the log): first non-running thinking/text rows,
   * then finished tool rows, then finished subagent / answered question rows.
   * Never evicts `status === "waiting"` questions or `status === "running"` tools/subagents.
   */
  private makeRoom(): boolean {
    const want = Math.max(1, Math.floor(this.limit / 10));
    const drop = new Set<number>();
    const isProtected = (r: AgentEvent): boolean =>
      (r.kind === "question" && r.status === "waiting") ||
      ((r.kind === "tool" || r.kind === "subagent") && r.status === "running");

    // Pass 1: evict oldest thinking / text_delta / text rows first
    for (let i = 0; i < this.rows.length && drop.size < want; i++) {
      const r = this.rows[i]!;
      if (!isProtected(r) && (r.kind === "thinking" || r.kind === "text_delta" || r.kind === "text")) {
        drop.add(i);
      }
    }
    // Pass 2: evict oldest finished tool rows
    for (let i = 0; i < this.rows.length && drop.size < want; i++) {
      if (drop.has(i)) continue;
      const r = this.rows[i]!;
      if (!isProtected(r) && r.kind === "tool" && r.status !== "running") {
        drop.add(i);
      }
    }
    // Pass 3: evict oldest finished subagent or already-answered question rows
    for (let i = 0; i < this.rows.length && drop.size < want; i++) {
      if (drop.has(i)) continue;
      const r = this.rows[i]!;
      if (
        !isProtected(r) &&
        ((r.kind === "subagent" && r.status !== "running") || (r.kind === "question" && r.status !== "waiting"))
      ) {
        drop.add(i);
      }
    }

    if (!drop.size) return false;
    for (const i of drop) this.outputChars -= outputLength(this.rows[i]!);
    this.rows = this.rows.filter((_, i) => !drop.has(i));
    this.dropped += drop.size;
    this.toolIndex.clear();
    this.questionIndex.clear();
    this.subagentIndex.clear();
    this.rows.forEach((r, i) => {
      if (r.id == null) return;
      if (r.kind === "tool") this.toolIndex.set(String(r.id), i);
      else if (r.kind === "question") this.questionIndex.set(String(r.id), i);
      else if (r.kind === "subagent") this.subagentIndex.set(String(r.id), i);
    });
    return true;
  }

  private trimOutputs(): void {
    for (let i = 0; i < this.rows.length && this.outputChars > this.outputBudget; i++) {
      const r = this.rows[i]!;
      const len = outputLength(r);
      if (r.status === "running" || len <= 300) continue;
      const short = clipOutput(String(r.output), 200, 100);
      this.rows[i] = { ...r, output: short };
      this.outputChars -= len - short.length;
    }
  }
}
