import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { stripMementoContext } from "../memento-context.js";
import { sqliteRows, sqliteRun } from "../sqlite.js";
import { antigravityTranscriptFile, trimTrailingSlashes, type AntigravitySessionInfo } from "./types.js";

let summariesCache: { home: string; map: Map<string, AntigravitySessionInfo>; at: number } | undefined;

export function invalidateSummariesCache(): void {
  summariesCache = undefined;
}

function readSummariesDb(dbPath: string, map: Map<string, AntigravitySessionInfo>): boolean {
  if (!existsSync(dbPath)) return false;
  let rows = sqliteRows(
    dbPath,
    "SELECT conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth FROM conversation_summaries WHERE status != 'deleted'",
  );
  if (!rows) {
    rows = sqliteRows(dbPath, "SELECT conversation_id, title, workspace_uris FROM conversation_summaries WHERE status != 'deleted'");
  }
  if (!rows) return false;
  for (const row of rows) {
    const cid = String(row[0] ?? "").trim();
    const title = String(row[1] ?? "").replace(/\n/g, " ").trim();
    const wsUrisRaw = String(row[2] ?? "").trim();
    const parentConversationId = String(row[3] ?? "").trim() || undefined;
    const agentName = String(row[4] ?? "").trim() || undefined;
    const depthNum = row[5] != null && row[5] !== "" ? Number(row[5]) : undefined;
    const nestingDepth = typeof depthNum === "number" && Number.isFinite(depthNum) && depthNum > 0 ? depthNum : undefined;
    if (!cid) continue;

    let wsPath: string | undefined;
    let pName: string | undefined;
    if (wsUrisRaw) {
      const m = /"file:\/\/\/([^"]+)"|"file:\/\/([^"]+)"/.exec(wsUrisRaw);
      if (m) {
        const rawUri = m[1] || m[2];
        if (rawUri) {
          let cleaned = decodeURIComponent(rawUri);
          if (process.platform === "win32") {
            if (/^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
          } else {
            if (!cleaned.startsWith("/")) cleaned = "/" + cleaned;
          }
          wsPath = trimTrailingSlashes(cleaned.replace(/\\/g, "/"));
          const leaf = wsPath.split("/").pop();
          if (leaf && !["", "-", "--", "tmp", "temp", "dev", "desktop"].includes(leaf.toLowerCase())) {
            pName = leaf;
          }
        }
      }
    }

    const prev = map.get(cid);
    map.set(cid, {
      title: title || prev?.title || undefined,
      workspacePath: wsPath || prev?.workspacePath,
      projectName: pName || prev?.projectName,
      ...(parentConversationId || prev?.parentConversationId ? { parentConversationId: parentConversationId || prev?.parentConversationId } : {}),
      ...(agentName || prev?.agentName ? { agentName: agentName || prev?.agentName } : {}),
      ...(nestingDepth || prev?.nestingDepth ? { nestingDepth: nestingDepth || prev?.nestingDepth } : {}),
    });
  }
  return true;
}

function loadSummariesMap(home = homeDir()): Map<string, AntigravitySessionInfo> {
  // Read antigravity-cli first, then antigravity (Desktop authoritative store) so Desktop metadata wins when both have rows.
  const dbPaths = [
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity", "conversation_summaries.db"),
  ];
  const map = new Map<string, AntigravitySessionInfo>();
  if (!dbPaths.some((p) => existsSync(p))) return map;

  const now = Date.now();
  if (summariesCache && summariesCache.home === home && now - summariesCache.at < 15_000) {
    return summariesCache.map;
  }

  try {
    let anyOk = false;
    for (const dbPath of dbPaths) {
      if (readSummariesDb(dbPath, map)) anyOk = true;
    }
    if (!anyOk) throw new Error("conversation_summaries.db unreadable");
    summariesCache = { home, map, at: now };
  } catch {
    if (summariesCache && summariesCache.home === home) return summariesCache.map;
  }
  return map;
}

export function getAntigravitySessionInfo(sessionId: string, home = homeDir()): AntigravitySessionInfo | undefined {
  return loadSummariesMap(home).get(sessionId);
}

export function getAntigravityWorkspaces(home = homeDir()): string[] {
  const map = loadSummariesMap(home);
  const seen = new Set<string>();
  for (const s of map.values()) {
    if (s.workspacePath) seen.add(s.workspacePath);
  }
  return Array.from(seen);
}

const JUNK_TITLE_SET = new Set([
  "",
  "start",
  "starting conversation",
  "starting the conversation",
  "starting the conversation...",
  "untitled",
  "unknown",
  "transcript",
  "transcript.jsonl",
  "conversation",
  "新对话",
  "新会话",
  "新建对话",
]);

const JUNK_PREFIXES = [
  "starting the conversation",
  "starting conversation",
  "new conversation",
  "agent-",
  "subagent-",
  "workflow-",
  "wf_",
  "wf-",
  "prompt-",
  "run-",
  "rollout-",
  "this session is being continued from a previous conversation",
  "the following is the codex agent history",
  "<recommended_plugins>",
  "<environment_context>",
  "<turn_aborted>",
  "[request interrupted",
  "[interrupted",
  "request interrupted",
  "turn aborted",
  "<ide_opened_file>",
  "<user_request>",
];

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isJunkAntigravityTitle(title?: string | null, sessionId?: string): boolean {
  if (!title) return true;
  const t = title.trim();
  if (!t) return true;
  // Corrupted / mojibake titles with replacement characters or raw control characters
  if (t.includes("\ufffd") || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(t)) return true;
  if (t.startsWith("\\n") || t.startsWith("\n") || t.startsWith("\\r") || t.startsWith("\r")) return true;
  if (t.startsWith("【前文对话历史") || t.startsWith("【前序会话核心记忆快照") || t.startsWith("Memento: 【前序会话核心记忆快照")) return true;
  if (/(?:\\[0-7]{3}){2,}/.test(t)) return true;
  const lower = t.toLowerCase();
  if (JUNK_TITLE_SET.has(lower)) return true;
  for (const p of JUNK_PREFIXES) {
    if (lower.startsWith(p)) return true;
  }
  if (t.startsWith("{") || t.startsWith("[{") || t.startsWith('{"')) return true;
  if (/^\\[dswDSWbB]/.test(t) || t.includes("(.*?)") || t.startsWith("<") || t.startsWith("re.search")) return true;
  if (t.endsWith(".jsonl") || t.endsWith(".json") || t.endsWith(".pbtxt") || t.endsWith(".sqlite") || t.endsWith(".md")) return true;
  if (UUID_RE.test(t)) return true;
  if (sessionId && (t === sessionId || t === sessionId.slice(0, 8))) return true;
  return false;
}

function asciiLower(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[i]!;
  }
  return out;
}

/**
 * Removes all case-insensitive `<tagName>...</tagName>` blocks in O(n) linear time
 * without regex backtracking. Unclosed opening tags are left untouched.
 */
export function stripXmlTagBlock(text: string, tagName: string): string {
  if (!text || !tagName) return text;
  const openTag = `<${tagName.toLowerCase()}>`;
  const closeTag = `</${tagName.toLowerCase()}>`;
  const lower = asciiLower(text);
  let openIdx = lower.indexOf(openTag);
  if (openIdx === -1) return text;

  const parts: string[] = [];
  let cursor = 0;
  while (openIdx !== -1) {
    const closeIdx = lower.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx === -1) break;
    if (openIdx > cursor) parts.push(text.slice(cursor, openIdx));
    cursor = closeIdx + closeTag.length;
    openIdx = lower.indexOf(openTag, cursor);
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
}

/**
 * Extracts the inner body of the first case-insensitive `<tagName>...</tagName>` block
 * in O(n) linear time without regex backtracking.
 */
export function extractXmlTagBlock(text: string, tagName: string): string | undefined {
  if (!text || !tagName) return undefined;
  const openTag = `<${tagName.toLowerCase()}>`;
  const closeTag = `</${tagName.toLowerCase()}>`;
  const lower = asciiLower(text);
  const openIdx = lower.indexOf(openTag);
  if (openIdx === -1) return undefined;
  const bodyStart = openIdx + openTag.length;
  const closeIdx = lower.indexOf(closeTag, bodyStart);
  if (closeIdx === -1) return undefined;
  return text.slice(bodyStart, closeIdx);
}

export function extractUserTitleFromText(text: string): string | undefined {
  if (!text) return undefined;
  let cleaned = text;
  cleaned = stripXmlTagBlock(cleaned, "ADDITIONAL_METADATA");
  cleaned = stripXmlTagBlock(cleaned, "USER_SETTINGS_CHANGE");
  cleaned = stripXmlTagBlock(cleaned, "CONTEXT_SUMMARY");
  cleaned = stripXmlTagBlock(cleaned, "system");
  cleaned = stripMementoContext(cleaned);
  const reqBody = extractXmlTagBlock(cleaned, "USER_REQUEST");
  if (reqBody) {
    cleaned = reqBody;
  }
  cleaned = cleaned.replace(/\\n/g, "\n").replace(/\\r/g, "").trim();
  // Strip multi-turn continuation preambles
  cleaned = cleaned.replace(/^【前序会话核心记忆快照[\s\S]*?【执行规则】[\s\S]*?当前用户指令[：:]\s*/i, "");
  cleaned = cleaned.replace(/^【前序会话核心记忆快照[\s\S]*?当前用户指令[：:]\s*/i, "");
  cleaned = cleaned.replace(/^【前文对话历史[^】]*】[\s\S]*?【当前用户指令】\s*/i, "");
  cleaned = cleaned.replace(/^【前文对话历史[^】]*】[\s\S]*?\n\s*用户[：:]\s*/i, "");
  cleaned = cleaned.replace(/^【前序会话核心记忆快照[\s\S]*?\n\s*用户[：:]\s*/i, "");
  cleaned = cleaned.replace(/^【前文对话历史[^】]*】\s*/i, "");
  cleaned = cleaned.replace(/^【前序会话核心记忆快照[\s\S]*?】\s*/i, "");
  cleaned = cleaned.replace(/^用户[：:]\s*/i, "").trim();
  const firstLine = cleaned.split("\n")[0]?.trim();
  if (!firstLine) return undefined;
  const cand = firstLine.slice(0, 60).trim();
  if (!cand || isJunkAntigravityTitle(cand)) return undefined;
  return cand;
}

function extractTitleFromLine(line: string): string | undefined {
  if (!line.trim()) return undefined;
  try {
    const step = JSON.parse(line) as {
      source?: string;
      type?: string;
      content?: unknown;
    };
    if (step && typeof step.content === "string") {
      if (step.type === "USER_INPUT" || step.source === "USER_EXPLICIT") {
        const cand = extractUserTitleFromText(step.content);
        if (cand) return cand;
      }
    }
  } catch {
    const cand = extractUserTitleFromText(line);
    if (cand) return cand;
  }
  return undefined;
}

function extractTitleFromFileStream(filePath: string, maxLines = 50): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    let remainder = "";
    let linesChecked = 0;

    while (linesChecked < maxLines) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const chunk = remainder + buffer.toString("utf8", 0, bytesRead);
      const parts = chunk.split("\n");
      remainder = parts.pop() ?? "";

      for (const line of parts) {
        if (!line.trim()) continue;
        linesChecked++;
        const cand = extractTitleFromLine(line);
        if (cand) return cand;
        if (linesChecked >= maxLines) break;
      }
    }

    if (remainder.trim() && linesChecked < maxLines) {
      const cand = extractTitleFromLine(remainder);
      if (cand) return cand;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        logDaemonDiagIfUnexpected("antigravity.pb.closeFd", closeErr);
      }
    }
  }
  return undefined;
}

export function extractTitleFromTranscript(linesOrFilePath: string[] | string): string | undefined {
  if (typeof linesOrFilePath === "string") {
    if (!existsSync(linesOrFilePath)) return undefined;
    return extractTitleFromFileStream(linesOrFilePath);
  }

  if (Array.isArray(linesOrFilePath)) {
    for (const line of linesOrFilePath.slice(0, 50)) {
      const cand = extractTitleFromLine(line);
      if (cand) return cand;
    }
  }
  return undefined;
}

export function updateAntigravitySessionTitle(sessionId: string, newTitle: string, home = homeDir()): boolean {
  if (!sessionId || !newTitle || isJunkAntigravityTitle(newTitle, sessionId)) return false;
  const trimmedTitle = newTitle.trim().slice(0, 100);
  let updatedDb = false;

  for (const subdir of ["antigravity", "antigravity-cli"] as const) {
    const dbPath = join(home, ".gemini", subdir, "conversation_summaries.db");
    if (existsSync(dbPath)) {
      if (sqliteRun(dbPath, "UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?", [trimmedTitle, sessionId])) {
        updatedDb = true;
      }
    }
  }

  summariesCache = undefined;

  try {
    const annDir = join(home, ".gemini", "antigravity", "annotations");
    if (!existsSync(annDir)) {
      mkdirSync(annDir, { recursive: true });
    }
    const annPath = join(annDir, `${sessionId}.pbtxt`);
    const escapedForPbtxt = trimmedTitle.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    writeFileSync(annPath, `title:"${escapedForPbtxt}"\n`, "utf8");
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.writeAnnotation", err, { sessionId });
  }

  return updatedDb;
}

export function healAntigravitySession(
  sessionId: string,
  linesOrFilePath: string[] | string,
  currentTitle?: string,
  home = homeDir(),
): string | undefined {
  if (currentTitle && !isJunkAntigravityTitle(currentTitle, sessionId)) {
    return currentTitle;
  }

  let cand = extractTitleFromTranscript(linesOrFilePath);
  if (!cand && Array.isArray(linesOrFilePath)) {
    const transcriptFile = antigravityTranscriptFile(sessionId, home);
    if (transcriptFile) {
      cand = extractTitleFromTranscript(transcriptFile);
    }
  }

  if (cand) {
    updateAntigravitySessionTitle(sessionId, cand, home);
    return cand;
  }

  return undefined;
}

const failedHealCache = new Map<string, { mtimeMs: number; size: number }>();

/** Clears memoized unhealable Antigravity transcript entries (for tests). */
export function resetHealFailureCache(): void {
  failedHealCache.clear();
}

export async function healAllAntigravitySessions(home = homeDir()): Promise<number> {
  const map = loadSummariesMap(home);
  let count = 0;
  const activeTranscripts = new Set<string>();
  for (const [cid, info] of map.entries()) {
    if (!info.title || isJunkAntigravityTitle(info.title, cid)) {
      const transcriptFile = antigravityTranscriptFile(cid, home);
      if (!transcriptFile) continue;
      activeTranscripts.add(transcriptFile);
      let st: { mtimeMs: number; size: number };
      try {
        const s = statSync(transcriptFile);
        st = { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        continue;
      }
      const prevFailed = failedHealCache.get(transcriptFile);
      if (prevFailed && prevFailed.mtimeMs === st.mtimeMs && prevFailed.size === st.size) {
        continue;
      }
      const healed = healAntigravitySession(cid, transcriptFile, undefined, home);
      if (healed) {
        failedHealCache.delete(transcriptFile);
        count++;
      } else {
        failedHealCache.set(transcriptFile, st);
      }
    }
  }
  const homePrefix = join(home, ".gemini");
  for (const k of failedHealCache.keys()) {
    if (k.startsWith(homePrefix) && !activeTranscripts.has(k)) {
      failedHealCache.delete(k);
    }
  }
  return count;
}
