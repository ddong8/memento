import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { AgyBackgroundState } from "../agy-background.js";
import { childFinalStep } from "../agy-subagent.js";
import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { antigravityTranscriptFile, type AntigravityAppDataDir } from "./types.js";

const BG_SCAN_CHUNK_BYTES = 256 * 1024;
const TAILER_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TAILER_STEP_SOURCES = 4_000;

/**
 * The background tasks and subagents an Antigravity conversation started at or after `since` (ms) and hasn't
 * seen end, from its transcript (transcript_full.jsonl lines). A task ends with the system message it sends
 * ("[Message] … sender=<id> … Task id "<id>" finished with result"), a step reporting its end, or the
 * agent stopping it (manage_task / manage_subagents). Steps that only show a file never count: they may quote any id.
 */
export function openBackgroundTasks(transcript: string, since: number, parentId?: string, childEnded?: (id: string) => boolean): string[] {
  const state = new AgyBackgroundState();
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let step: unknown;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step && typeof step === "object" && !Array.isArray(step)) state.feed(step as Record<string, unknown>, since, parentId);
  }
  return state.openIds(childEnded);
}

// A transcript can be removed or replaced while the agent is writing. A polling
// error must not escape an interval and take down unrelated tasks in the daemon.
function statTranscript(file: string) {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.tailer.stat", err);
    return undefined;
  }
}

function closeTranscript(fd: number): void {
  try {
    closeSync(fd);
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.tailer.close", err);
  }
}

// Only consult children whose parent already received a reply without a terminal status.
// Bound disk reads even for long sessions. Partial or missing records keep the child open.
function childTranscriptEnded(id: string, home: string): boolean {
  const file = antigravityTranscriptFile(id, home, true);
  if (!file) return false;
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const buf = Buffer.alloc(Math.min(size, 128 * 1024));
    fd = openSync(file, "r");
    const n = readSync(fd, buf, 0, buf.length, size - buf.length);
    const tail = buf.toString("utf8", 0, n).trimEnd();
    const last = tail.slice(tail.lastIndexOf("\n") + 1);
    return !!last && !!childFinalStep(JSON.parse(last));
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.readChildTranscript", err, undefined, { ignoreSyntaxError: true });
    return false;
  } finally {
    if (fd !== undefined) closeTranscript(fd);
  }
}

/**
 * Streams a transcript file in bounded chunks (256 KB) and feeds each JSONL record into
 * `AgyBackgroundState` without loading multi-tens-of-MB `transcript_full.jsonl` files whole into RAM.
 */
export function openBackgroundTasksFromFile(
  filePath: string,
  since: number,
  parentId?: string,
  childEnded?: (id: string) => boolean,
  chunkBytes = BG_SCAN_CHUNK_BYTES,
): string[] {
  const state = new AgyBackgroundState();
  const feedLine = (line: string) => {
    if (!line.trim()) return;
    let step: unknown;
    try {
      step = JSON.parse(line);
    } catch {
      return;
    }
    if (step && typeof step === "object" && !Array.isArray(step)) {
      state.feed(step as Record<string, unknown>, since, parentId);
    }
  };
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.max(4096, chunkBytes));
    const decoder = new StringDecoder("utf8");
    let remainder = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const chunk = remainder + decoder.write(buf.subarray(0, n));
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        if (nl === -1) break;
        feedLine(chunk.slice(start, nl));
        start = nl + 1;
      }
      remainder = chunk.slice(start);
    }
    const tail = remainder + decoder.end();
    if (tail) feedLine(tail);
  } finally {
    closeTranscript(fd);
  }
  return state.openIds(childEnded);
}

/**
 * The background tasks a run of Google's agy CLI in conversation `conversationId` left running
 * (see openBackgroundTasks); undefined when its transcript can't be read.
 */
export function agyCliOpenBackgroundTasks(
  conversationId: string,
  since: number,
  home = homeDir(),
  appDataDir?: AntigravityAppDataDir,
): string[] | undefined {
  if (!/^[\w-]+$/.test(conversationId)) return undefined;
  const dirs: AntigravityAppDataDir[] = appDataDir === "antigravity" ? ["antigravity", "antigravity-cli"] : ["antigravity-cli", "antigravity"];
  for (const subdir of dirs) {
    const logs = join(home, ".gemini", subdir, "brain", conversationId, ".system_generated", "logs");
    for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
      try {
        return openBackgroundTasksFromFile(join(logs, name), since, conversationId, (id) => childTranscriptEnded(id, home));
      } catch (err) {
        logDaemonDiagIfUnexpected("antigravity.readBgTranscript", err, { file: name });
      }
    }
  }
  return undefined;
}

/**
 * Incrementally tails `~/.gemini/<appDataDir>/brain/<id>/.system_generated/logs/transcript.jsonl`
 * while an official `agy` CLI process is running, reading only newly appended bytes so Memento can
 * surface backgrounded commands, thinking, blocked tool calls and completed replies live without
 * waiting for `agy --output-format stream-json`'s head-of-line-blocked stdout serializer.
 */
export class AgyCliTranscriptTailer {
  private sessionId?: string;
  private activeSubdir: AntigravityAppDataDir = "antigravity-cli";
  private readonly files = new Map<string, { offset: number; ino: number; remainder: string; decoder: StringDecoder }>();
  private readonly childVersions = new Map<string, string>();
  private readonly stepSources = new Map<string, string>();
  private readonly taskLogSizes = new Map<string, number>();
  hasUnread = false;
  get attached(): boolean {
    return this.files.size > 0;
  }

  constructor(
    private readonly home = homeDir(),
    initialSessionId?: string,
    private readonly preferredSubdir: AntigravityAppDataDir = "antigravity-cli",
  ) {
    this.activeSubdir = preferredSubdir;
    if (initialSessionId) this.attach(initialSessionId, true);
  }

  /** Attaches to a conversation ID; when `fromEnd` is true (resuming an existing session before spawn), starts at current EOF. */
  attach(sessionId: string, fromEnd = false): void {
    const sid = sessionId.trim();
    if (!sid || !/^[\w-]+$/.test(sid) || sid === this.sessionId) return;
    this.sessionId = sid;
    this.files.clear();
    this.childVersions.clear();
    this.stepSources.clear();
    this.taskLogSizes.clear();
    this.hasUnread = false;
    if (fromEnd) this.poll(true);
  }

  /** Both transcript variants can coexist. Each file has its own byte cursor. */
  poll(fromEnd = false): Record<string, unknown>[] {
    this.hasUnread = false;
    if (!this.sessionId) return [];
    const dirs: AntigravityAppDataDir[] =
      this.preferredSubdir === "antigravity" ? ["antigravity", "antigravity-cli"] : ["antigravity-cli", "antigravity"];
    const steps: Record<string, unknown>[] = [];
    for (const subdir of dirs) {
      const logs = join(this.home, ".gemini", subdir, "brain", this.sessionId, ".system_generated", "logs");
      let found = false;
      for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
        const file = join(logs, name);
        const info = statTranscript(file);
        if (!info?.isFile()) continue;
        this.activeSubdir = subdir;
        found = true;
        let cursor = this.files.get(file);
        if (!cursor || cursor.ino !== info.ino || cursor.offset > info.size) {
          cursor = { offset: fromEnd ? info.size : 0, ino: info.ino, remainder: "", decoder: new StringDecoder("utf8") };
          this.files.set(file, cursor);
        }
        if (cursor.offset === info.size) continue;
        let fd: number | undefined;
        try {
          fd = openSync(file, "r");
          const buf = Buffer.allocUnsafe(Math.min(info.size - cursor.offset, TAILER_CHUNK_BYTES));
          const read = readSync(fd, buf, 0, buf.length, cursor.offset);
          if (read <= 0) continue;
          cursor.offset += read;
          const more = cursor.offset < info.size;
          if (more) this.hasUnread = true;
          const lines = (cursor.remainder + cursor.decoder.write(buf.subarray(0, read))).split("\n");
          cursor.remainder = lines.pop() ?? "";
          // The last record may have been flushed without a trailing newline.
          if (!more && cursor.remainder.trimEnd().endsWith("}")) {
            try {
              JSON.parse(cursor.remainder);
              lines.push(cursor.remainder);
              cursor.remainder = "";
            } catch {
              // An inner object may end at the write boundary. Keep it for the next poll.
            }
          }
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const step = JSON.parse(line) as unknown;
              if (!step || typeof step !== "object" || Array.isArray(step)) continue;
              const row = step as Record<string, unknown>;
              // A delayed second transcript may replay an already completed launch.
              // Accept new occurrences in the same log, including reused job numbers.
              if (typeof row.step_index === "number" && (row.type === "GENERIC" || row.type === "SYSTEM_MESSAGE" || Array.isArray(row.tool_calls))) {
                const calls = Array.isArray(row.tool_calls) ? row.tool_calls.length : 0;
                const key = [row.step_index, row.type, row.status, row.created_at, calls].join(":");
                const previous = this.stepSources.get(key);
                if (previous && previous !== name) continue;
                if (!this.stepSources.has(key) && this.stepSources.size >= MAX_TAILER_STEP_SOURCES) {
                  const oldest = this.stepSources.keys().next().value;
                  if (oldest !== undefined) this.stepSources.delete(oldest);
                }
                this.stepSources.set(key, name);
              }
              steps.push(row);
            } catch (err) {
              logDaemonDiagIfUnexpected("antigravity.tailer.parseLine", err, undefined, { ignoreSyntaxError: true });
            }
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("antigravity.tailer.read", err);
        } finally {
          if (fd !== undefined) closeTranscript(fd);
        }
      }
      if (found) break;
    }
    return steps;
  }

  /** Child work can progress while the parent's transcript is completely quiet.
   * Read the bounded tail only for a new or changed child that has sent a reply. */
  backgroundSnapshot(state: AgyBackgroundState): { ids: string[]; activity: boolean } {
    let activity = this.hasBackgroundLogGrowth(state.commands.values());
    const ended = new Set<string>();
    for (const id of state.children) {
      const file = antigravityTranscriptFile(id, this.home, true);
      if (!file) continue;
      const info = statTranscript(file);
      if (!info) continue;
      const replied = state.replies.has(id);
      const version = `${info.ino}:${info.size}:${info.mtimeMs}:${replied}`;
      const previous = this.childVersions.get(id);
      if (previous === version) continue;
      this.childVersions.set(id, version);
      if (previous !== undefined) activity = true;
      if (replied && childTranscriptEnded(id, this.home)) ended.add(id);
    }
    return { ids: state.openIds((id) => ended.has(id)), activity };
  }

  /** Returns true when any active background task's log file grew since the previous check. */
  hasBackgroundLogGrowth(shortTaskIds: Iterable<string>): boolean {
    if (!this.sessionId) return false;
    const tasksDir = join(this.home, ".gemini", this.activeSubdir, "brain", this.sessionId, ".system_generated", "tasks");
    let grew = false;
    for (const shortId of shortTaskIds) {
      const p = join(tasksDir, `${shortId}.log`);
      try {
        const sz = statSync(p).size;
        const prev = this.taskLogSizes.get(shortId);
        if (prev !== undefined && sz > prev) grew = true;
        this.taskLogSizes.set(shortId, sz);
      } catch (err) {
        logDaemonDiagIfUnexpected("antigravity.tailer.statTaskLog", err, { shortId });
      }
    }
    return grew;
  }
}
