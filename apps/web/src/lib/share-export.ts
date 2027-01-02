import { getApiBase } from "./api-client";
import { sanitizeSafeHref, sanitizeSafeMediaSrc } from "./safe-url";

export interface SharedAttachment {
  id?: string;
  name: string;
  url: string;
  mime?: string;
  size?: number;
  kind?: "image" | "audio" | "video" | "document" | "text" | "other" | string;
}

export interface SharedSource {
  title?: string;
  url?: string;
  path?: string;
  snippet?: string;
  type?: string;
}

export interface ExportableTurn {
  role: string;
  content: string;
  images?: string[];
  attachments?: SharedAttachment[];
  thinking?: string | null;
  toolCalls?: Array<{
    name?: string;
    args?: unknown;
    result?: unknown;
  }>;
  sources?: unknown[];
  created_at?: string | null;
}

export interface ExportableConversation {
  id: string;
  title: string;
  tool_id?: string;
  created_at: string | null;
  turns: ExportableTurn[];
}

export interface OutlineItem {
  turnIndex: number;
  label: string;
  anchorId: string;
}

/** Resolve a signed relative media path (e.g. `/api/chat-attachments/...`) to a full playable URL. */
export function resolveSharedMediaUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    const safeRel = sanitizeSafeHref(trimmed);
    if (!safeRel) return "";
    const base = getApiBase().replace(/\/+$/, "");
    return sanitizeSafeHref(base ? `${base}${safeRel}` : safeRel);
  }
  return sanitizeSafeMediaSrc(trimmed, { allowDataImage: true, allowDataAudioVideo: true });
}

/** Append `download=1` safely onto a signed media URL when appropriate. */
export function buildSharedDownloadUrl(rawUrl: string): string {
  const href = sanitizeSafeHref(resolveSharedMediaUrl(rawUrl));
  if (!href || href.startsWith("blob:")) return href;
  if (href.includes("download=1")) return href;
  return sanitizeSafeHref(`${href}${href.includes("?") ? "&" : "?"}download=1`);
}

/** Format bytes to concise human-readable text. */
export function formatByteSize(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Infer attachment category cleanly from explicit kind, MIME type, or file extension. */
export function inferAttachmentCategory(att: Pick<SharedAttachment, "kind" | "mime" | "name" | "url">): "image" | "audio" | "video" | "document" | "text" | "other" {
  const explicit = (att.kind || "").toLowerCase();
  if (explicit === "image" || explicit === "audio" || explicit === "video" || explicit === "document" || explicit === "text") {
    return explicit;
  }
  const mime = (att.mime || "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return "text";

  const ext = (att.name || att.url || "").split("?")[0]!.split(".").pop()?.toLowerCase() || "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic"].includes(ext)) return "image";
  if (["mp3", "wav", "m4a", "aac", "ogg", "flac", "opus", "amr", "webm"].includes(ext)) return "audio";
  if (["mp4", "mov", "m4v", "mkv", "avi"].includes(ext)) return "video";
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "rtf", "pages", "numbers", "key"].includes(ext)) return "document";
  if (["md", "txt", "json", "yaml", "yml", "ts", "tsx", "js", "py", "html", "css", "sql", "log"].includes(ext)) return "text";
  return "other";
}

/** Extract clean, readable question titles for quick jump navigation in long shared conversations. */
export function buildConversationOutline(turns: ExportableTurn[], convPrefix = "turn"): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (!turn || turn.role !== "user") continue;
    const cleaned = (turn.content || "")
      .replace(/```[\s\S]*?```/g, " [代码] ")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, " [图片] ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[#>*`_~\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const fallback =
      turn.attachments && turn.attachments.length > 0
        ? `附件：${turn.attachments[0]!.name}`
        : turn.images && turn.images.length > 0
          ? "图片提问"
          : `第 ${items.length + 1} 轮提问`;
    const label = cleaned ? (cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned) : fallback;
    items.push({
      turnIndex: i,
      label,
      anchorId: `${convPrefix}-${i}`,
    });
  }
  return items;
}

/** Normalize heterogeneous backend source entries into clean display objects. */
export function normalizeSharedSources(raw?: unknown[]): SharedSource[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: SharedSource[] = [];
  for (const item of raw) {
    if (!item) continue;
    if (typeof item === "string") {
      const s = item.trim();
      const safeUrl = /^https?:\/\//i.test(s) ? sanitizeSafeHref(s) || undefined : undefined;
      if (s) out.push({ title: s, url: safeUrl });
      continue;
    }
    if (typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const title = String(obj.title || obj.name || obj.path || obj.url || "").trim();
      const rawItemUrl = typeof obj.url === "string" ? obj.url.trim() : "";
      const url = /^https?:\/\//i.test(rawItemUrl) ? sanitizeSafeHref(rawItemUrl) || undefined : undefined;
      const path = typeof obj.path === "string" ? obj.path : undefined;
      const snippet = typeof obj.snippet === "string" ? obj.snippet : undefined;
      if (title || url) {
        out.push({ title: title || url, url, path, snippet });
      }
    }
  }
  return out;
}

/** Build a clean Markdown document for copying or downloading shared conversations. */
export function buildSharedConversationsMarkdown(
  title: string,
  conversations: ExportableConversation[],
  ownerName?: string,
): string {
  const lines: string[] = [];
  lines.push(`# ${title || "Memento 对话分享"}`);
  if (ownerName) {
    lines.push("");
    lines.push(`> 分享人：${ownerName} · 由 Memento 生成`);
  }

  for (let ci = 0; ci < conversations.length; ci++) {
    const conv = conversations[ci]!;
    if (conversations.length > 1) {
      lines.push("");
      lines.push(`## ${ci + 1}. ${conv.title || `对话 ${ci + 1}`}`);
    }
    for (const turn of conv.turns) {
      lines.push("");
      const roleHeader = turn.role === "user" ? "### 提问" : "### 回复";
      lines.push(roleHeader);
      lines.push("");
      if (turn.attachments && turn.attachments.length > 0) {
        for (const att of turn.attachments) {
          const safeAttUrl = sanitizeSafeHref(resolveSharedMediaUrl(att.url));
          lines.push(safeAttUrl ? `- 附件：[${att.name}](${safeAttUrl})` : `- 附件：${att.name}`);
        }
        lines.push("");
      }
      if (turn.content && turn.content.trim()) {
        lines.push(turn.content.trim());
      }
    }
    if (ci < conversations.length - 1) {
      lines.push("");
      lines.push("---");
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

/** Format a friendly display name for known AI tools. */
export function formatToolDisplayName(toolId?: string | null): string {
  if (!toolId) return "";
  const map: Record<string, string> = {
    ask: "Memento AI 执事",
    "claude-code": "Claude Code",
    claude_code: "Claude Code",
    claude: "Claude Code",
    codex: "Codex",
    antigravity: "Antigravity",
    workbuddy: "WorkBuddy",
    cursor: "Cursor",
    gemini: "Gemini CLI",
    opencode: "OpenCode",
    windsurf: "Windsurf",
    vscode: "VS Code",
    kiro: "Kiro",
    copilot: "Copilot CLI",
    obsidian: "Obsidian",
    alma: "Alma",
  };
  return map[toolId.toLowerCase()] || toolId;
}

/** Map a backend tool_id string to a BrandMark registry id when a dedicated vector emblem exists. */
export function resolveToolBrandId(toolId?: string | null): string | null {
  if (!toolId) return null;
  const key = toolId.trim().toLowerCase().replace(/-/g, "_");
  const alias: Record<string, string> = {
    claude: "claude_code",
    claude_code: "claude_code",
    codex: "codex",
    antigravity: "antigravity",
    workbuddy: "workbuddy",
    cursor: "cursor",
    gemini: "gemini",
    gemini_cli: "gemini",
    opencode: "opencode",
    windsurf: "windsurf",
    vscode: "vscode",
    kiro: "kiro",
    copilot: "copilot",
    obsidian: "obsidian",
    alma: "alma",
  };
  return alias[key] ?? null;
}

/** Estimate reading duration in whole minutes (>= 1) across CJK + Latin text. */
export function estimateReadingMinutes(conversations: ExportableConversation[]): number {
  let cjk = 0;
  let words = 0;
  for (const conv of conversations) {
    for (const turn of conv.turns || []) {
      const text = turn.content || "";
      if (!text) continue;
      const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
      cjk += cjkMatches ? cjkMatches.length : 0;
      const latin = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, " ").trim();
      if (latin) words += latin.split(/\s+/).length;
    }
  }
  const mins = cjk / 380 + words / 220;
  return Math.max(1, Math.round(mins));
}

/** Sanitize a string into a safe download filename. */
export function sanitizeExportFilename(name: string, ext = "md"): string {
  const cleaned = (name || "memento-share")
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  const base = cleaned || "memento-share";
  return base.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? base : `${base}.${ext}`;
}
