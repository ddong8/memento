// Extracts compact, budgeted structured execution evidence from recent device_tasks
// so agent switches / post-rewind continuations inherit verified files, test results,
// and unresolved errors instead of relying solely on truncated prose turns.

export interface HandoffTaskRecord {
  id: string;
  status?: string | null;
  payload?: unknown;
  events?: unknown;
  error?: string | null;
  createdAt?: string | null;
}

const DEFAULT_MAX_CHARS = 3200;
const MAX_MODIFIED_FILES = 15;
const MAX_VERIFY_RUNS = 6;
const MAX_ISSUES = 6;
const MAX_TRACE_TASKS = 4;

const FILE_WRITE_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "create_file",
  "delete_file",
  "save_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_patch",
  "str_replace_editor",
  "str_replace_based_edit_tool",
  "patch",
  "file_edit",
  "file_write",
]);

const SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "run_command",
  "execute",
  "exec",
  "terminal",
  "cmd",
  "command",
  "powershell",
  "sh",
  "zsh",
]);

const VERIFY_CMD_RE =
  /(?:^|[\s/;&|])(test|vitest|pytest|jest|mocha|build|tsc|typecheck|lint|eslint|verify|curl|kubectl)(?:\b|[:._-])/i;

interface MergedToolCall {
  id?: string;
  name: string;
  detail: string;
  path?: string;
  status: string;
  output: string;
}

interface MergedQuestion {
  id?: string;
  question: string;
  status: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function compactText(raw: string, maxLen: number): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxLen - 1))}…`;
}

function cleanFilePath(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  // Strip common prefixes like "Edit ", "Write ", "file: "
  s = s.replace(/^(?:edit|write|create|update|modify|patch|delete|file)\s*[:：]?\s+/i, "").trim();
  // Strip wrapping quotes or backticks
  s = s.replace(/^["'`]+|["'`]+$/g, "").trim();
  // Strip trailing line range suffixes like " (L10-L20)" or ":10-20" or " (+10 -2)"
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim();
  s = s.replace(/:\d+(?:-\d+)?$/, "").trim();
  // Strip leading ./
  s = s.replace(/^\.\//, "");
  if (!s || s.length > 220) return null;
  // Reject obvious prose without path separators or file extension
  if (/\s{2,}/.test(s)) return null;
  if (!s.includes("/") && !s.includes("\\") && !/\.[A-Za-z0-9]{1,12}$/.test(s)) return null;
  return s;
}

function extractTaskToolLabel(task: HandoffTaskRecord): string {
  const pl = asRecord(task.payload);
  const raw =
    (typeof pl?.binary === "string" && pl.binary.trim()) ||
    (typeof pl?.execution_mode === "string" && pl.execution_mode.trim()) ||
    (typeof pl?.action === "string" && pl.action.trim()) ||
    "agent";
  return raw.slice(0, 24);
}

function parseTaskEvents(rawEvents: unknown): {
  tools: MergedToolCall[];
  checkpointFiles: string[];
  workspaceFiles: string[];
  workspaceErrors: string[];
  unansweredQuestions: string[];
} {
  const events = Array.isArray(rawEvents) ? rawEvents : [];
  const toolsById = new Map<string, MergedToolCall>();
  const toolOrder: MergedToolCall[] = [];
  const questionsById = new Map<string, MergedQuestion>();
  const questionOrder: MergedQuestion[] = [];
  const checkpointFiles: string[] = [];
  const workspaceFiles: string[] = [];
  const workspaceErrors: string[] = [];

  for (const raw of events) {
    const ev = asRecord(raw);
    if (!ev) continue;
    const kind = String(ev.kind ?? "").toLowerCase();

    if (kind === "tool") {
      const id = typeof ev.id === "string" && ev.id.trim() ? ev.id.trim() : "";
      const name = typeof ev.name === "string" ? ev.name.trim() : "";
      const detail = typeof ev.detail === "string" ? ev.detail.trim() : typeof ev.command === "string" ? ev.command.trim() : "";
      const pathField =
        typeof ev.path === "string"
          ? ev.path.trim()
          : typeof ev.file_path === "string"
            ? ev.file_path.trim()
            : typeof ev.target === "string"
              ? ev.target.trim()
              : "";
      const status = typeof ev.status === "string" ? ev.status.trim().toLowerCase() : "";
      const output = typeof ev.output === "string" ? ev.output.trim() : typeof ev.error === "string" ? ev.error.trim() : "";

      if (id && toolsById.has(id)) {
        const existing = toolsById.get(id)!;
        if (name) existing.name = name;
        if (detail) existing.detail = detail;
        if (pathField) existing.path = pathField;
        if (status) existing.status = status;
        if (output) existing.output = output;
      } else {
        const rec: MergedToolCall = {
          ...(id ? { id } : {}),
          name,
          detail,
          ...(pathField ? { path: pathField } : {}),
          status: status || "done",
          output,
        };
        if (id) toolsById.set(id, rec);
        toolOrder.push(rec);
      }
    } else if (kind === "checkpoint") {
      if (Array.isArray(ev.files)) {
        for (const item of ev.files) {
          const path = typeof item === "string" ? item : typeof asRecord(item)?.path === "string" ? String(asRecord(item)!.path) : "";
          const cleaned = cleanFilePath(path);
          if (cleaned) checkpointFiles.push(cleaned);
        }
      }
    } else if (kind === "workspace") {
      if (Array.isArray(ev.files)) {
        for (const item of ev.files) {
          const path = typeof item === "string" ? item : typeof asRecord(item)?.path === "string" ? String(asRecord(item)!.path) : "";
          const cleaned = cleanFilePath(path);
          if (cleaned) workspaceFiles.push(cleaned);
        }
      }
      const wsStatus = String(ev.status ?? "").toLowerCase();
      if ((wsStatus === "failed" || wsStatus === "conflict") && typeof ev.error === "string" && ev.error.trim()) {
        workspaceErrors.push(compactText(ev.error, 140));
      }
    } else if (kind === "question") {
      const id = typeof ev.id === "string" && ev.id.trim() ? ev.id.trim() : "";
      const qText = typeof ev.question === "string" ? ev.question.trim() : typeof ev.text === "string" ? ev.text.trim() : "";
      const status = typeof ev.status === "string" ? ev.status.trim().toLowerCase() : "waiting";
      if (id && questionsById.has(id)) {
        const existing = questionsById.get(id)!;
        if (qText) existing.question = qText;
        if (status) existing.status = status;
      } else {
        const rec: MergedQuestion = { ...(id ? { id } : {}), question: qText, status };
        if (id) questionsById.set(id, rec);
        questionOrder.push(rec);
      }
    }
  }

  const unansweredQuestions = questionOrder
    .filter((q) => q.status !== "answered" && q.question)
    .map((q) => compactText(q.question, 140));

  return { tools: toolOrder, checkpointFiles, workspaceFiles, workspaceErrors, unansweredQuestions };
}

/**
 * Extracts compact, strictly budgeted structured execution evidence from recent `device_tasks`
 * belonging to a conversation. Returns `""` when no concrete evidence is found.
 */
export function buildHandoffEvidenceBlock(
  tasks: readonly HandoffTaskRecord[],
  opts?: { maxChars?: number; conversationId?: string },
): string {
  if (!tasks.length) return "";
  const rawMax = opts?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxChars = Math.max(80, Math.floor(Number.isFinite(rawMax) ? rawMax : DEFAULT_MAX_CHARS));

  const hasTimestamps = tasks.some((t) => typeof t.createdAt === "string" && Number.isFinite(Date.parse(t.createdAt)));
  const orderedTasks = hasTimestamps
    ? [...tasks].sort((a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0))
    : [...tasks];

  const modifiedFiles: string[] = [];
  const modifiedSet = new Set<string>();
  const addFile = (rawPath: string) => {
    if (modifiedFiles.length >= MAX_MODIFIED_FILES) return;
    const cleaned = cleanFilePath(rawPath);
    if (!cleaned || modifiedSet.has(cleaned)) return;
    modifiedSet.add(cleaned);
    modifiedFiles.push(cleaned);
  };

  const verifyRuns: string[] = [];
  const verifySeen = new Set<string>();
  const issues: string[] = [];
  const issueSeen = new Set<string>();
  const addIssue = (line: string) => {
    if (issues.length >= MAX_ISSUES) return;
    const norm = line.trim();
    if (!norm || issueSeen.has(norm)) return;
    issueSeen.add(norm);
    issues.push(norm);
  };

  const traceAnchors: string[] = [];
  const traceSeen = new Set<string>();

  for (const task of orderedTasks) {
    const idShort = String(task.id || "").slice(0, 8) || "unknown";
    const taskStatus = String(task.status || "unknown").toLowerCase();
    const taskTool = extractTaskToolLabel(task);
    const parsed = parseTaskEvents(task.events);

    let contributed = false;

    // Files: iterate newest-first within each task (checkpoint/workspace first, then reverse tool order)
    for (let i = parsed.checkpointFiles.length - 1; i >= 0; i--) {
      const before = modifiedFiles.length;
      addFile(parsed.checkpointFiles[i]!);
      if (modifiedFiles.length > before) contributed = true;
    }
    for (let i = parsed.workspaceFiles.length - 1; i >= 0; i--) {
      const before = modifiedFiles.length;
      addFile(parsed.workspaceFiles[i]!);
      if (modifiedFiles.length > before) contributed = true;
    }

    for (let i = parsed.tools.length - 1; i >= 0; i--) {
      const t = parsed.tools[i]!;
      const toolKey = t.name.toLowerCase();

      if (FILE_WRITE_TOOLS.has(toolKey)) {
        const candidate = t.path || t.detail;
        if (candidate) {
          const before = modifiedFiles.length;
          addFile(candidate);
          if (modifiedFiles.length > before || modifiedSet.has(cleanFilePath(candidate) ?? "")) {
            contributed = true;
          }
        }
      }

      if (SHELL_TOOLS.has(toolKey) && t.detail && VERIFY_CMD_RE.test(t.detail)) {
        const cmdKey = t.detail.replace(/\s+/g, " ").trim().toLowerCase();
        if (verifyRuns.length < MAX_VERIFY_RUNS && !verifySeen.has(cmdKey)) {
          verifySeen.add(cmdKey);
          const passed = t.status === "done" || t.status === "succeeded" || t.status === "success";
          const tag = passed ? "[已验证通过]" : "[未通过/待修复]";
          const cmdClip = compactText(t.detail, 140);
          const errNote = !passed && t.output ? ` · ${compactText(t.output, 80)}` : "";
          verifyRuns.push(`- ${tag} \`${cmdClip}\`${errNote}`);
          contributed = true;
        }
      }

      if (t.status === "failed" || t.status === "error") {
        const label = t.name || "tool";
        const detail = compactText(t.output || t.detail || "执行失败", 120);
        addIssue(`- 工具失败(${label}): ${detail}`);
        contributed = true;
      }
    }

    for (const wsErr of parsed.workspaceErrors) {
      addIssue(`- 工作区同步异常: ${wsErr}`);
      contributed = true;
    }
    for (const q of parsed.unansweredQuestions) {
      addIssue(`- 待确认问题: ${q}`);
      contributed = true;
    }
    if ((taskStatus === "failed" || taskStatus === "timeout") && typeof task.error === "string" && task.error.trim()) {
      addIssue(`- 任务异常(${idShort}): ${compactText(task.error, 140)}`);
      contributed = true;
    }

    if (contributed && traceAnchors.length < MAX_TRACE_TASKS && !traceSeen.has(idShort)) {
      traceSeen.add(idShort);
      traceAnchors.push(`${idShort} (${taskTool}/${taskStatus})`);
    }
  }

  if (!modifiedFiles.length && !verifyRuns.length && !issues.length) {
    return "";
  }

  const sections: string[] = [];
  sections.push("### 前序执行结构化证据（自动提取）");
  if (traceAnchors.length) {
    sections.push(`来源任务: ${traceAnchors.join("、")}`);
  }
  if (modifiedFiles.length) {
    sections.push(`已修改/涉及文件 (${modifiedFiles.length}):\n${modifiedFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  if (verifyRuns.length) {
    sections.push(`最近验证与构建记录:\n${verifyRuns.join("\n")}`);
  }
  if (issues.length) {
    sections.push(`未解决错误或待确认项:\n${issues.join("\n")}`);
  }

  // Strictly enforce maxChars budget section-by-section, then line-by-line if needed.
  const outLines: string[] = [];
  let used = 0;
  for (const sec of sections) {
    const sep = outLines.length ? 2 : 0;
    if (used + sep + sec.length <= maxChars) {
      outLines.push(sec);
      used += sep + sec.length;
      continue;
    }
    const remaining = maxChars - used - sep;
    if (remaining <= 24) break;
    const subLines = sec.split("\n");
    const kept: string[] = [];
    let subUsed = 0;
    for (const ln of subLines) {
      const lnSep = kept.length ? 1 : 0;
      if (subUsed + lnSep + ln.length <= remaining - 1) {
        kept.push(ln);
        subUsed += lnSep + ln.length;
      } else if (!kept.length && remaining > 4) {
        kept.push(`${ln.slice(0, remaining - 1)}…`);
        break;
      } else {
        break;
      }
    }
    if (kept.length) {
      outLines.push(kept.join("\n"));
    }
    break;
  }

  let result = outLines.join("\n\n");
  if (result.length > maxChars) {
    result = maxChars > 1 ? `${result.slice(0, maxChars - 1)}…` : result.slice(0, maxChars);
  }
  return result;
}
