import type { TaskChunkMessage } from "../task-adapters.js";

export const MAX_TASK_LOG_BUFFER = 2000;

/**
 * Generates monotonic sequence numbers per task and maintains a bounded ring buffer
 * of emitted chunks so disconnects can replay missed output idempotently.
 */
export class TaskLogBuffer {
  private readonly seqByTask = new Map<string, number>();
  private readonly chunksByTask = new Map<string, TaskChunkMessage[]>();

  constructor(private readonly maxEntries = MAX_TASK_LOG_BUFFER) {}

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
    let buf = this.chunksByTask.get(taskId);
    if (!buf) {
      buf = [];
      this.chunksByTask.set(taskId, buf);
    }
    buf[(nextSeq - 1) % this.maxEntries] = msg;
    return msg;
  }

  getBuffered(taskId: string, fromSeq = 1): TaskChunkMessage[] {
    const buf = this.chunksByTask.get(taskId);
    if (!buf) return [];
    const end = this.seqByTask.get(taskId) ?? 0;
    const start = Math.max(end - buf.length + 1, Math.ceil(fromSeq));
    const chunks: TaskChunkMessage[] = [];
    for (let seq = start; seq <= end; seq++) {
      chunks.push(buf[(seq - 1) % this.maxEntries]!);
    }
    return chunks;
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
