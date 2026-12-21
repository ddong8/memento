export type AgentEvent = Record<string, unknown> & { kind: string };

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
export const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
export const str = (v: unknown): string | undefined => (v == null ? undefined : String(v));

export function decode(line: string): Json | null {
  const text = line.trim();
  if (!text.startsWith("{")) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

export const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** Maximum accumulated text characters retained per stream parser (2 MB; preserves head + tail beyond this). */
export const MAX_PARSER_TEXT_CHARS = 2_000_000;
const MAX_PARSER_ERROR_CHARS = 256_000;
const PARSER_TRUNCATE_MARKER = "\n\n... [输出超过内存上限，已自动折叠中间部分并保留头尾] ...\n\n";

/**
 * Appends `chunk` to `current` with an optional `separator` while enforcing a character ceiling.
 * Once `limit` is exceeded, compacts to ~90% of `limit` keeping 40% head and 60% tail so long-running
 * tasks cannot grow V8 heap unboundedly and consecutive small chunks avoid re-slicing on every write.
 */
export function appendCappedText(current: string, chunk: string, separator = "", limit = MAX_PARSER_TEXT_CHARS): string {
  if (!chunk) return current;
  const combined = current ? (separator ? `${current}${separator}${chunk}` : `${current}${chunk}`) : chunk;
  if (combined.length <= limit) return combined;
  const budget = Math.max(200, limit - PARSER_TRUNCATE_MARKER.length);
  const target = Math.max(200, Math.floor(budget * 0.9));
  const headLen = Math.floor(target * 0.4);
  const tailLen = target - headLen;
  return `${combined.slice(0, headLen)}${PARSER_TRUNCATE_MARKER}${combined.slice(-tailLen)}`;
}

/** Most of a tool's output a step keeps: the head plus the tail, where errors and summaries end up. */
export const TOOL_OUTPUT_HEAD = 1200;
export const TOOL_OUTPUT_TAIL = 600;

export function clipOutput(text: string, head = TOOL_OUTPUT_HEAD, tail = TOOL_OUTPUT_TAIL): string {
  const t = text.trim();
  if (t.length <= head + tail + 40) return t;
  const lines = t.slice(head, t.length - tail).split("\n").length - 1;
  return `${t.slice(0, head)}\n… 省略 ${t.length - head - tail} 字${lines > 0 ? `（${lines} 行）` : ""} …\n${t.slice(-tail)}`;
}

/** Keys that say what a tool call is about, in the order they're worth showing. */
const DETAIL_KEYS = [
  "file_path", "notebook_path", "path", "filePath", "file", "target_file", "TargetFile", "AbsolutePath", "Path",
  "command", "cmd", "CommandLine", "url", "Url", "query", "Query", "q", "pattern", "Pattern",
  "description", "task_id", "taskId", "bash_id", "shell_id", "skill", "name", "title", "subject", "prompt", "message",
];

/**
 * A one-line summary of any tool's arguments: the first telling key, else the first short string,
 * else a few key=value pairs. For tools nothing knows by name (MCP and the like).
 */
export function toolArgsDetail(input: Json): string {
  for (const k of DETAIL_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return clip(firstLine(v), 200);
    if (typeof v === "number") return String(v);
  }
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.trim() && v.length <= 200) return clip(firstLine(v), 200);
  }
  const pairs = Object.entries(input)
    .filter(([, v]) => v != null && v !== "" && typeof v !== "object")
    .slice(0, 3)
    .map(([k, v]) => `${k}=${String(v)}`);
  return clip(firstLine(pairs.join(" ")), 200);
}

/**
 * A session id as an agent could have made it, trimmed; undefined for anything else. Ids are UUIDs or
 * similar tokens (letters, digits, `-_.:@`): quotes, backslashes, backticks or CJK mean text was taken
 * for one (2026-11-16: `session_id: ""` in a source file Antigravity read became the session `\"\"`, and
 * every turn after it failed to resume).
 */
export function cleanSessionId(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  const s = id.trim();
  return /^[A-Za-z0-9][\w.:@-]{3,199}$/.test(s) ? s : undefined;
}

export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(isObject)
      .filter((b) => b.type === "text")
      .map((b) => String(b.text ?? ""))
      .join("\n");
  }
  return "";
}

/** An MCP call's result as text: Codex hands it over as {content: [{type: "text", text}]} or a plain string. */
export function mcpResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (isObject(result)) {
    const text = toolResultText(result.content);
    if (text) return text;
    if (isObject(result.Ok)) return mcpResultText(result.Ok);
    if (result.Err != null) return String(result.Err);
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

type BinaryParserFactory = (binary: string) => AgentStreamParser;
let binaryParserFactory: BinaryParserFactory | undefined;

export function registerBinaryParserFactory(factory: BinaryParserFactory): void {
  binaryParserFactory = factory;
}

export abstract class AgentStreamParser {
  sessionId: string | undefined;
  /** Error text reported inside the stream (not on stderr), for retry decisions. */
  errors = "";
  /** Whether the agent spawned background tasks or processes that are still actively running. */
  isStillRunning = false;
  /** Active background task or process IDs detected in the stream. */
  activeBackgroundTasks = new Set<string>();
  /** OS PIDs explicitly reported for detached shell jobs (for example `[1] 12345`). */
  backgroundProcessPids = new Set<number>();
  /**
   * The stream reports every background task's end, so isStillRunning is the whole answer and the
   * agent's own words ("left it running in the background") mustn't override it (detectStillRunning).
   */
  tracksBackgroundTasks = false;
  /** The model the run uses, as the agent names it when it starts (its default when none was asked for). */
  model = "";

  /** The agent's final answer, once known. */
  abstract get finalText(): string | undefined;

  /**
   * Events from one stdout line; empty for lines that carry nothing to show.
   * Returns null when the line isn't JSON, so the caller can pass it through.
   */
  abstract feed(line: string): AgentEvent[] | null;

  static forBinary(binary: string): AgentStreamParser {
    if (!binaryParserFactory) {
      throw new Error("AgentStreamParser factory not initialized; import from agent-stream.js");
    }
    return binaryParserFactory(binary);
  }

  protected addError(message: string): void {
    this.errors = appendCappedText(this.errors, `${message}\n`, "", MAX_PARSER_ERROR_CHARS);
  }
}
