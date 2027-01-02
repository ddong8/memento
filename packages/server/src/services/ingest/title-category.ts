// Title self-healing, category inference, parent-session extraction & sensitive-token redaction
// extracted from ingest-service.ts.
import { logServerDiagIfUnexpected } from "../../diag-log";
import { stripMementoContext } from "../injected-context";

export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  claude_code: "Claude Code",
  openclaw: "OpenClaw",
  codex: "Codex",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  obsidian: "Obsidian",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  kiro: "Kiro",
  copilot: "Copilot CLI",
  windsurf: "Windsurf",
  vscode: "VS Code",
  hermes: "Hermes",
  alma: "Alma",
  workspace: "本地项目",
  claude_desktop: "Claude Desktop",
  gemini_app: "Google Gemini",
  chatgpt: "ChatGPT",
  external_chat: "外部对话归档",
};

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isJunkOrUuidTitle(title: string | null | undefined, sessionId?: string | null): boolean {
  if (!title) return true;
  const rawS = String(title);
  if (/^(?:\n|\r|\\n|\\r|\\\\n|\\\\r)/.test(rawS)) return true;
  const t = rawS.trim();
  if (!t) return true;
  if (/^(?:用户: |用户：|助手: |助手：|user: |assistant: )/.test(t)) return true;
  const low = t.toLowerCase();
  if (
    ["transcript", "transcript.jsonl", "conversation", "untitled", "unknown", "start", "starting the conversation", "starting conversation"].includes(low)
  ) {
    return true;
  }
  if (
    ["starting the conversation", "starting conversation", "agent-", "subagent-", "workflow-", "wf_", "wf-", "prompt-", "run-", "rollout-"].some((p) =>
      low.startsWith(p),
    )
  ) {
    return true;
  }
  if (low.startsWith("this session is being continued from a previous conversation")) return true;
  if (t.startsWith("【前序会话核心记忆快照") || t.startsWith("【前文对话历史】") || t.startsWith("Memento: 【前序会话核心记忆快照")) return true;
  if (low.startsWith("the following is the codex agent history")) return true;
  if (low.startsWith("<recommended_plugins>") || low.startsWith("<environment_context>") || low.startsWith("<turn_aborted>")) return true;
  if (["[request interrupted", "[interrupted", "request interrupted", "turn aborted", "<turn_aborted"].some((p) => low.startsWith(p))) return true;
  if (["{", "[{", '{"', '{"type"', '{"timestamp"', '{"step_index"'].some((p) => t.startsWith(p))) return true;
  if (low.startsWith("<ide_opened_file>") || low.startsWith("<environment_context>") || low.startsWith("<user_request>")) return true;
  if (/\\[dswDSWbB]/.test(t) || t.includes("(.*?)") || t.includes("<") || t.startsWith("re.search")) return true;
  if (t.includes("\ufffd") || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(t)) return true;
  if (/(?:\\[0-7]{3}){2,}/.test(t)) return true;
  if (/^\s*(?:\\n)?\d+:/.test(t)) return true;
  if ([".jsonl", ".json", ".pbtxt", ".sqlite", ".md"].some((e) => low.endsWith(e))) return true;
  if (UUID_RE.test(t)) return true;
  if (sessionId && (t === sessionId || t === sessionId.slice(0, 8))) return true;
  return false;
}

const INJECTED_CONTEXT_RES = [
  /^【前序会话核心记忆快照[\s\S]*?【执行规则】[\s\S]*?当前用户指令[：:]\s*/,
  /^【前序会话核心记忆快照[\s\S]*?当前用户指令[：:]\s*/,
  /^【前文对话历史】[\s\S]*?【当前用户指令】\s*/,
  /^【前文对话历史】[\s\S]*?\n\s*用户[：:]\s*/,
  /^【前序会话核心记忆快照[\s\S]*?\n\s*用户[：:]\s*/,
  /^【前文对话历史】\s*/,
  /^【前序会话核心记忆快照[\s\S]*?】\s*/,
];

export function safeDecodePbtxtString(s: string): string {
  if (!s) return "";
  return s
    .replace(/\\([\\nrt"])|(?:\\[0-7]{1,3})+/g, (match, ch?: string) => {
      if (ch !== undefined) {
        switch (ch) {
          case "\\":
            return "\\";
          case '"':
            return '"';
          case "n":
          case "t":
            return " ";
          case "r":
            return "";
          default:
            return match;
        }
      }
      const bytes: number[] = [];
      for (const m of match.matchAll(/\\([0-7]{1,3})/g)) bytes.push(parseInt(m[1]!, 8));
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
      } catch {
        return bytes.map((b) => String.fromCharCode(b)).join("");
      }
    })
    .trim();
}

export function stripInjectedContext(content: string): string {
  let res = content;
  for (let pass = 0; pass < 8; pass++) {
    const before = res;
    res = stripMementoContext(res);
    for (const pat of INJECTED_CONTEXT_RES) {
      const next = res.replace(pat, "");
      if (next !== res) {
        res = next;
        break;
      }
    }
    if (res.startsWith("用户: ")) res = res.slice(4);
    else if (res.startsWith("用户：")) res = res.slice(3);
    if (res === before) break;
  }
  return res;
}

export function titleFromUserMessages(contents: (string | null | undefined)[], sessionId?: string | null): string | null {
  for (const content of contents) {
    if (!content) continue;
    const cand = stripInjectedContext(content.trim()).trim().split("\n")[0]!.trim().slice(0, 60);
    if (cand && !isJunkOrUuidTitle(cand, sessionId)) return cand;
  }
  return null;
}

export function extractCustomTitle(content: string | null | undefined, sessionId?: string | null): string | null {
  if (!content || !content.includes('"customTitle"')) return null;
  // Auto-stamped `Memento: ...` entries come from per-turn `--name` flags where the first valid one is the
  // original title; explicit renames (Claude Code `/rename` or Memento `session_rename`, without the
  // `Memento: ` prefix) override it, with the latest explicit rename winning.
  let firstAuto: string | null = null;
  let latestExplicit: string | null = null;
  for (const m of content.matchAll(/"customTitle"\s*:\s*"((?:[^"\\]|\\.)+)"/g)) {
    const raw = m[1]!;
    let cand: string;
    try {
      cand = String(JSON.parse(`"${raw}"`)).trim();
    } catch {
      cand = raw.trim();
    }
    if (isJunkOrUuidTitle(cand, sessionId)) continue;
    const isAuto = cand.startsWith("Memento: ");
    if (isAuto) cand = cand.slice("Memento: ".length).trim();
    if (!cand || isJunkOrUuidTitle(cand, sessionId)) continue;
    if (isAuto) {
      if (!firstAuto) firstAuto = cand.slice(0, 60);
    } else {
      latestExplicit = cand.slice(0, 60);
    }
  }
  return latestExplicit ?? firstAuto;
}

const NON_TRANSCRIPT_TOOLS = new Set(["claude_code", "workbuddy", "cursor"]);

export function inferCategory(toolId: string, category: string, _contentType: string, relativePath: string): string {
  const normalized = category === "notes" ? "note" : category;
  if (normalized !== "conversation" || !NON_TRANSCRIPT_TOOLS.has(toolId)) return normalized;
  const low = relativePath.replaceAll("\\", "/").toLowerCase();
  if (low.endsWith(".md")) {
    if (toolId === "cursor" || `/${low}`.includes("/memory/")) return "memory";
    if (low.startsWith("plans/")) return "plan";
  } else if (toolId === "cursor" && low.endsWith(".json")) {
    return "config";
  }
  return normalized;
}

export function parentSessionIdFromContent(content: string | null | undefined): string | null {
  if (!content) return null;
  if (content.includes('"isSidechain"') && /"isSidechain"\s*:\s*true/.test(content)) {
    const m = /"sessionId"\s*:\s*"([0-9a-fA-F-]{32,36})"/.exec(content);
    if (m) return m[1]!;
  }
  const firstNl = content.indexOf("\n");
  const firstLine = firstNl === -1 ? content : content.slice(0, firstNl);
  if (firstLine.includes('"session_meta"') && (firstLine.includes("parent_thread_id") || firstLine.includes("thread_spawn"))) {
    try {
      const meta = JSON.parse(firstLine) as Record<string, unknown>;
      if (meta?.type === "session_meta" && meta.payload && typeof meta.payload === "object") {
        const p = meta.payload as Record<string, unknown>;
        const ownId = String(p.id ?? "").trim();
        let parentTid = String(p.parent_thread_id ?? "").trim();
        if (!parentTid && p.source && typeof p.source === "object") {
          const sub = (p.source as Record<string, unknown>).subagent;
          if (sub && typeof sub === "object") {
            const sp = (sub as Record<string, unknown>).thread_spawn;
            if (sp && typeof sp === "object") parentTid = String((sp as Record<string, unknown>).parent_thread_id ?? "").trim();
          }
        }
        if (parentTid && parentTid !== ownId) return parentTid;
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("ingest-service.parentSessionIdFromContent.L202", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  const gm = /Reviewed Codex session id:\s*([0-9a-fA-F-]{36})/.exec(content);
  if (gm) return gm[1]!;
  if (firstLine.includes('"parent_conversation_id"')) {
    const am = /"parent_conversation_id"\s*:\s*"([0-9a-fA-F-]{32,36})"/.exec(firstLine);
    if (am) return am[1]!;
  }
  return null;
}

export function extractLatestAiTitle(content: string | null | undefined): string | null {
  if (!content || !content.includes('"aiTitle"')) return null;
  const matches = [...content.matchAll(/"aiTitle"\s*:\s*"([^"]+)"/g)];
  if (!matches.length) return null;
  const cand = matches[matches.length - 1]![1]!.trim();
  return cand || null;
}

const RESANITIZE_PATTERNS: [RegExp, string][] = [
  [/sk-[a-zA-Z0-9]{20,}/g, "[API_KEY_REDACTED]"],
  [/ghp_[a-zA-Z0-9]{36}/g, "[GITHUB_TOKEN_REDACTED]"],
  [/bot\d+:[A-Za-z0-9_-]{35}/g, "[TELEGRAM_BOT_TOKEN_REDACTED]"],
  [/-----BEGIN\s+(?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END\s+(?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/gm, "[PRIVATE_KEY_REDACTED]"],
];

export function resanitize(text: string): { text: string; hadSensitive: boolean } {
  let out = text;
  let found = false;
  for (const [pat, rep] of RESANITIZE_PATTERNS) {
    const next = out.replace(pat, rep);
    if (next !== out) {
      found = true;
      out = next;
    }
  }
  return { text: out, hadSensitive: found };
}

export function extractSessionId(metadata: Record<string, unknown>, relativePath: string): string {
  let sid = String(metadata.session_id || relativePath.split("/").pop()!.split(".")[0] || "").trim();
  if ((!sid || sid === "transcript") && relativePath.includes("brain/")) {
    const bm = /brain\/([0-9a-fA-F-]+)\//.exec(relativePath);
    if (bm) sid = bm[1]!;
  }
  return sid;
}

export function parsePbtxtAnnotationTitle(rawTitle: string | null | undefined, content: string | null | undefined, sid: string): string | null {
  let cand = rawTitle ?? null;
  if (!cand && content) {
    const m = /title:\s*"([^"]+)"/.exec(content);
    if (m) cand = m[1]!.trim();
  }
  if (!cand || cand.includes("(.*?)") || cand.endsWith(".pbtxt")) return null;
  if (cand.includes("\\")) cand = safeDecodePbtxtString(cand);
  return isJunkOrUuidTitle(cand, sid) ? null : cand;
}
