// Pure tool-call input/output parsing, Antigravity Python dict parser & step synthesis
// extracted from `session-timeline.ts`.
import { logServerDiagIfUnexpected } from "../../diag-log";

export const TOOL_OUTPUT_MAX = 4000;
export const TOOL_DETAIL_MAX = 4000;

export interface RawMessageRow {
  lineNumber: number;
  role: string | null;
  messageType: string | null;
  content: string;
  metadata: unknown;
  timestamp: string | null;
}

export interface TimelineTurn {
  role: string;
  content: string;
  created_at?: string | null;
  started_at?: string | null;
  line_number?: number;
  thinking?: string;
  toolCalls?: Record<string, unknown>[];
  steps?: Record<string, unknown>[];
  sources?: Record<string, unknown>[];
  images?: string[];
  attachments?: Record<string, unknown>[];
  duration_ms?: number | null;
  task_id?: string | null;
  agent_session_id?: string | null;
  model?: string | null;
  execution_mode?: string | null;
  origin?: string;
  origin_line?: number;
  [k: string]: unknown;
}

const BINARY_OF_TOOL: Record<string, string> = {
  claude_code: "claude",
  codex: "codex",
  antigravity: "agy",
  workbuddy: "workbuddy",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "opencode",
  kiro: "kiro",
  copilot: "copilot",
};

const TOOL_DETAIL_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "Command",
  "file_path",
  "notebook_path",
  "path",
  "filePath",
  "file",
  "target_file",
  "TargetFile",
  "AbsolutePath",
  "Path",
  "File",
  "url",
  "Url",
  "query",
  "Query",
  "q",
  "pattern",
  "Pattern",
  "SearchPath",
  "DirectoryPath",
  "description",
  "skill",
  "name",
  "title",
  "prompt",
  "message",
];

/**
 * A flat Python dict literal, as Antigravity writes tool inputs: {'CommandLine': '"git status"', 'Cwd': '"/x"'}
 * (string values are themselves JSON-encoded). The Python server read them with ast.literal_eval; the TS port
 * only tried JSON and showed the whole literal as the step (2026-12-03, caught by the ported tests).
 */
export function parsePyDict(text: string): Record<string, unknown> | null {
  const src = text.trim();
  if (!src.startsWith("{") || !src.endsWith("}")) return null;
  let i = 1;
  const out: Record<string, unknown> = {};
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const str = (): string | null => {
    const q = src[i];
    if (q !== "'" && q !== '"') return null;
    i++;
    let v = "";
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\\" && i + 1 < src.length) {
        const n = src[i + 1]!;
        v += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        i += 2;
      } else v += src[i++];
    }
    if (src[i] !== q) return null;
    i++;
    return v;
  };
  for (;;) {
    ws();
    if (src[i] === "}") return out;
    const key = str();
    if (key === null) return null;
    ws();
    if (src[i] !== ":") return null;
    i++;
    ws();
    let value: unknown = str();
    if (value === null) {
      const m = /^(-?\d+(?:\.\d+)?|True|False|None)/.exec(src.slice(i));
      if (!m) return null;
      i += m[0].length;
      value = m[0] === "True" ? true : m[0] === "False" ? false : m[0] === "None" ? null : Number(m[0]);
    } else if (typeof value === "string" && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        const inner = JSON.parse(value) as unknown;
        if (typeof inner === "string") value = inner;
      } catch (diagErr) {
        logServerDiagIfUnexpected("session-timeline.parsePyDict.L162", diagErr, undefined, { ignoreSyntaxError: true });
      }
    }
    out[key] = value;
    ws();
    if (src[i] === ",") i++;
    else if (src[i] !== "}") return null;
  }
}

export function extractToolDetail(rawInput: unknown): string {
  if (!rawInput) return "";
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return extractToolDetail(parsed);
      } catch {
        const py = parsePyDict(trimmed);
        if (py) return extractToolDetail(py);
      }
    }
    return trimmed.slice(0, TOOL_DETAIL_MAX);
  }
  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const k of TOOL_DETAIL_KEYS) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, TOOL_DETAIL_MAX);
    }
    return JSON.stringify(rec).slice(0, TOOL_DETAIL_MAX);
  }
  return String(rawInput).slice(0, TOOL_DETAIL_MAX);
}

export function cleanToolOutput(text: string): { stdout: string; exitCode: number } {
  let rest = (text || "").replace(/\r\n/g, "\n");
  while (true) {
    const m = /^\s*(?:Created At|Completed At):[^\n]*\n?/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  let exitCode = 0;
  const cm = /^\s*Command exited with code (-?\d+)\.?[^\n]*\n?/.exec(rest);
  if (cm) {
    exitCode = Number(cm[1]);
    rest = rest.slice(cm[0].length).replace(/^\s*Command output:[^\n]*\n?/, "");
  }
  return { stdout: rest.replace(/^\n+/, "").trimEnd(), exitCode };
}

export function parseToolCall(content: string, meta: Record<string, unknown>, at: string | null): Record<string, unknown> {
  const toolName = String(meta.tool_name || content.replace(/^\[Tool:\s*|^\[|\]$/g, "").split("\n")[0] || "tool").trim();
  let detail = extractToolDetail(meta.tool_input);
  if (!detail && content.includes("\n")) detail = content.slice(content.indexOf("\n") + 1).trim();
  return {
    type: "tool_call",
    tool: toolName,
    name: toolName,
    detail: detail.slice(0, TOOL_DETAIL_MAX),
    ...(at ? { at } : {}),
  };
}

export function stepsToToolCalls(
  steps: Record<string, unknown>[],
  opts: { idPrefix?: string; origin?: string; prompt?: string; stdout?: string } = {},
): Record<string, unknown>[] {
  if (!steps.length) return [];
  const origin = opts.origin || "agent";
  const binary = BINARY_OF_TOOL[origin] ?? origin;
  const idPrefix = opts.idPrefix || `session_${origin}`;
  const events: Record<string, unknown>[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    const name = String(s.name || s.tool || "tool");
    const detail = typeof s.detail === "string" ? s.detail : extractToolDetail(s.args);
    const outRaw = typeof s.output === "string" ? s.output : "";
    const status = s.status === "failed" || (typeof s.exit_code === "number" && s.exit_code !== 0) ? "failed" : "done";
    const ev: Record<string, unknown> = {
      kind: "tool",
      id: `${idPrefix}_${i}`,
      name,
      status,
    };
    if (detail) ev.detail = detail.slice(0, TOOL_DETAIL_MAX);
    if (outRaw) ev.output = outRaw.slice(-TOOL_OUTPUT_MAX);
    if (typeof s.at === "string" && s.at) ev.at = s.at;
    events.push(ev);
  }
  return [
    {
      id: idPrefix,
      tool_call_id: idPrefix,
      name: "run_on_device",
      action: "agent",
      binary,
      args: { action: "agent", binary, prompt: opts.prompt || "" },
      status: "executed",
      result: {
        status: "succeeded",
        exit_code: 0,
        stdout: opts.stdout || "",
        events,
      },
    },
  ];
}

export function rawStepCount(t: TimelineTurn): number {
  if (Array.isArray(t.toolCalls) && t.toolCalls.length) {
    let n = 0;
    for (const tc of t.toolCalls) {
      const res = tc && typeof tc === "object" ? ((tc as Record<string, unknown>).result as Record<string, unknown> | undefined) : undefined;
      if (Array.isArray(res?.events) && res.events.length) n += res.events.length;
      else n += 1;
    }
    return n;
  }
  return Array.isArray(t.steps) ? t.steps.length : 0;
}

export function turnStepCount(t: TimelineTurn | undefined): number {
  if (!t) return 0;
  // Stored cut down (turn-slim.ts): it had this many
  if (typeof t.steps_total === "number" && t.steps_total > 0) return Math.max(t.steps_total, rawStepCount(t));
  return rawStepCount(t);
}
