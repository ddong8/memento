import type { TaskChunkMessage } from "../task-adapters.js";

export const MAX_TASK_LOG_BUFFER = 2000;
/** Per-task character budget (~8M chars) so 2,000 giant chunks cannot retain hundreds of MB in RAM. */
export const MAX_TASK_LOG_CHARS = 8 * 1024 * 1024;

interface TaskBufferEntry {
  chunks: TaskChunkMessage[];
  chars: number;
}

/**
 * Generates monotonic sequence numbers per task and maintains a count- and character-bounded
 * buffer of emitted chunks so disconnects can replay missed output idempotently without OOM.
 */
export class TaskLogBuffer {
  private readonly seqByTask = new Map<string, number>();
  private readonly chunksByTask = new Map<string, TaskBufferEntry>();

  constructor(
    private readonly maxEntries = MAX_TASK_LOG_BUFFER,
    private readonly maxChars = MAX_TASK_LOG_CHARS,
  ) {}

  nextChunk(taskId: string, stream: "stdout" | "stderr", text: string, record: boolean): TaskChunkMessage {
    const nextSeq = (this.seqByTask.get(taskId) ?? 0) + 1;
    const msg: TaskChunkMessage = {
      type: "task_chunk",
      task_id: taskId,
      stream,
      text,
      seq: nextSeq,
      timestamp: Date.now(),
    };
    if (!record) return msg;
    this.seqByTask.set(taskId, nextSeq);
    let entry = this.chunksByTask.get(taskId);
    if (!entry) {
      entry = { chunks: [], chars: 0 };
      this.chunksByTask.set(taskId, entry);
    }
    entry.chunks.push(msg);
    entry.chars += text.length;
    while (entry.chunks.length > this.maxEntries || (entry.chars > this.maxChars && entry.chunks.length > 1)) {
      const evicted = entry.chunks.shift();
      if (evicted) entry.chars = Math.max(0, entry.chars - evicted.text.length);
    }
    return msg;
  }

  getBuffered(taskId: string, fromSeq = 1): TaskChunkMessage[] {
    const entry = this.chunksByTask.get(taskId);
    if (!entry || entry.chunks.length === 0) return [];
    const target = Math.ceil(fromSeq);
    const firstSeq = entry.chunks[0]!.seq ?? 1;
    if (target <= firstSeq) return [...entry.chunks];
    const startIdx = target - firstSeq;
    if (startIdx >= entry.chunks.length) return [];
    return entry.chunks.slice(startIdx);
  }

  stdoutSoFar(taskId: string): string {
    return this.getBuffered(taskId)
      .filter((m) => m.stream === "stdout")
      .map((m) => m.text)
      .join("")
      .trim();
  }

  clear(taskId: string): void {
    this.chunksByTask.delete(taskId);
    this.seqByTask.delete(taskId);
  }

  clearAll(): void {
    this.chunksByTask.clear();
    this.seqByTask.clear();
  }
}

/** Formats a user follow-up echo line with blank-line separation so markdown never glues together. */
export function formatInputEcho(prevStdout: string, text: string): string {
  const prefix = prevStdout.length === 0 ? "" : prevStdout.endsWith("\n\n") ? "" : prevStdout.endsWith("\n") ? "\n" : "\n\n";
  return `${prefix}[输入] ${text}\n\n`;
}
