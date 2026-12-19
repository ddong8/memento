import { stripTransientStatusPrefix } from "@/lib/text-utils";
import { ToolCallItem } from "@/components/ExecutionCard";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

/** A tool call as older turns and other agents stored it: binary/command sometimes on the call or a nested call. */
export type LooseToolCall = ToolCallItem & {
  binary?: string;
  command?: string;
  call?: { name?: string; binary?: string; command?: string; [field: string]: unknown } | null;
};

export type ExecutionMode = "ai" | "claude" | "codex" | "antigravity" | "workbuddy" | "opencode" | "gemini" | "cursor" | "kiro" | "copilot" | "shell";
export interface Source {
  id: string;
  title: string;
  relative_path: string;
  tool_id: string;
  category: string;
  synced_at: string | null;
  excerpt: string;
}

/** Where a client is in a run's event stream (see server services/ask_runs.py). */
export interface RunCursor {
  lastId: number;
  convId: string | null;
  executionMode?: string;
}

export interface AiContextStats {
  estimated_tokens: number;
  raw_tokens?: number;
  budget_tokens: number;
  total_turns?: number;
  active_turns?: number;
  compacted_turns?: number;
  has_checkpoint?: boolean;
  checkpoint_summary?: string;
  updated_at?: string | null;
  compact_recommended?: boolean;
  in_loop?: boolean;
}

export interface TurnCompactionNotice {
  scope: "history" | "in_loop" | string;
  mode: "auto" | "manual" | "overflow_recovery" | string;
  before_tokens: number;
  after_tokens: number;
  saved_tokens?: number;
  compacted_turns?: number;
  summary?: string;
}

export type ChatAttachmentKind = "image" | "audio" | "video" | "document" | "text" | "archive" | "file";

export interface ChatAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: ChatAttachmentKind;
  url: string;
  local_path?: string;
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const ATT_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"]);
const ATT_AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "wma", "amr", "aiff", "aif"]);
const ATT_VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "avi", "ogv", "flv"]);
const ATT_DOC_EXTS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "odt", "ods", "odp", "key", "pages", "numbers", "epub"]);
const ATT_ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const ATT_TEXT_EXTS = new Set([
  "txt", "log", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "env",
  "xml", "html", "htm", "css", "scss", "sql", "srt", "vtt",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "tsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1",
]);

export function inferAttachmentKind(filename: string, mime?: string): ChatAttachmentKind {
  const ext = (filename || "").split(".").pop()?.toLowerCase() || "";
  const m = (mime || "").split(";")[0].trim().toLowerCase();
  if (m.startsWith("image/") && m !== "image/svg+xml") return "image";
  if (ATT_IMAGE_EXTS.has(ext)) return "image";
  if (m.startsWith("audio/") || ATT_AUDIO_EXTS.has(ext)) return "audio";
  if (m.startsWith("video/") || ATT_VIDEO_EXTS.has(ext)) return "video";
  if (ATT_DOC_EXTS.has(ext) || m === "application/pdf" || m.includes("officedocument") || m.includes("msword") || m.includes("ms-excel") || m.includes("ms-powerpoint")) return "document";
  if (ATT_ARCHIVE_EXTS.has(ext) || m === "application/zip" || m === "application/gzip" || m.includes("compressed")) return "archive";
  if (ATT_TEXT_EXTS.has(ext) || m.startsWith("text/") || m === "application/json" || m === "application/xml") return "text";
  return "file";
}

export interface Turn {
  role: "user" | "assistant";
  content: string;
  images?: string[];
  attachments?: ChatAttachment[];
  thinking?: string;
  sources?: Source[];
  toolCalls?: ToolCallItem[];
  /** Older stored turns spelled it in snake case */
  tool_calls?: ToolCallItem[];
  id?: string;
  /** Its place in the whole conversation, when the page holds only the latest turns */
  index?: number;
  executionMode?: string;
  compaction?: TurnCompactionNotice;
  error?: boolean;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  duration_ms?: number;
  model?: string;
  execution_mode?: string;
  cached?: boolean;
  /** Said in the tool's own app (antigravity, claude_code, ...), merged from the session the conversation continues */
  origin?: string;
}

const ORIGIN_NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  claude_code: "Claude Code",
  codex: "Codex",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  kiro: "Kiro",
  copilot: "Copilot CLI",
};

const MODE_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  kiro: "Kiro",
  copilot: "Copilot CLI",
};

/** Display name for an execution mode in session previews and banners. */
export function executionModeLabel(mode: string | undefined): string {
  if (!mode) return "Assistant";
  return MODE_DISPLAY_NAMES[mode] || mode;
}

/** Where a turn merged from its session was said: "在 Antigravity 里" / "in Antigravity" */
export function originLabel(origin: string | undefined, zh = true): string | null {
  if (!origin) return null;
  const name = ORIGIN_NAMES[origin] || origin;
  return zh ? `在 ${name} 里` : `in ${name}`;
}

/**
 * The saved turns of a run that has ended, keeping what the page streamed where the save has not
 * caught up yet (a reply still empty, no tool calls). Neither list is changed: the saved one may
 * be the request cache's own object.
 */
export function mergeFinishedTurns(shown: Turn[], saved: Turn[]): Turn[] {
  const prevLast = shown[shown.length - 1];
  const nextLast = saved[saved.length - 1];
  if (prevLast?.role !== "assistant" || nextLast?.role !== "assistant") return saved;
  const keepContent = Boolean(prevLast.content?.trim()) && !nextLast.content?.trim();
  const keepCalls = Boolean(prevLast.toolCalls?.length) && !nextLast.toolCalls?.length;
  if (!keepContent && !keepCalls) return saved;
  return [
    ...saved.slice(0, -1),
    {
      ...nextLast,
      ...(keepContent ? { content: prevLast.content } : {}),
      ...(keepCalls ? { toolCalls: prevLast.toolCalls } : {}),
    },
  ];
}

const turnSignature = (t: Turn | undefined) =>
  t ? [t.role, t.created_at || "", t.content?.length ?? 0, t.toolCalls?.length ?? 0, t.error ? 1 : 0].join("|") : "";

/**
 * Whether the saved turns (the last `limit` of the conversation) show anything the screen does
 * not. Compared from the end: the screen may also hold earlier history loaded on top.
 */
export function turnsChanged(shown: Turn[], saved: Turn[], limit: number): boolean {
  if (saved.length > shown.length) return true;
  if (saved.length < shown.length && shown.length <= limit) return true;
  for (let k = 1; k <= Math.min(2, saved.length); k++) {
    if (turnSignature(shown[shown.length - k]) !== turnSignature(saved[saved.length - k])) return true;
  }
  return false;
}

export function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onDone);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onDone);
        window.removeEventListener("memento_wake_stream", onDone);
        window.removeEventListener("memento_app_active", onDone);
        document.removeEventListener("visibilitychange", onVisChange);
      }
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const onVisChange = () => {
      if (document.visibilityState === "visible") {
        onDone();
      }
    };
    timer = setTimeout(onDone, ms);
    signal?.addEventListener("abort", onDone);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onDone);
      window.addEventListener("memento_wake_stream", onDone);
      window.addEventListener("memento_app_active", onDone);
      document.addEventListener("visibilitychange", onVisChange);
    }
  });
}

export async function compressImageToDataUrl(file: File, maxDim = 1600, quality = 0.85): Promise<string> {
  // 1. 优先使用 OffscreenCanvas 与 createImageBitmap，GPU/后台线程异步解码与绘制，0ms 阻塞 UI 主线程
  if (typeof window !== "undefined" && "createImageBitmap" in window && "OffscreenCanvas" in window) {
    try {
      const bitmap = await createImageBitmap(file);
      let { width, height } = bitmap;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();

        // 优先使用现代 WebP 格式（体积减少 35% 且保留透明通道），降级为 JPEG
        let blob: Blob | null = null;
        try {
          blob = await canvas.convertToBlob({ type: "image/webp", quality });
        } catch {
          blob = null;
        }
        if (!blob || blob.type !== "image/webp") {
          blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
        }

        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(blob!);
        });
      }
    } catch (err) {
      logWebDiagIfUnexpected("turns:compressImageToDataUrl", err);
    }
  }

  // 2. 经典 DOM Canvas 兜底
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(e.target?.result as string);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        // 优先 WebP 编码，不支持则降级为 JPEG
        let dataUrl = canvas.toDataURL("image/webp", quality);
        if (!dataUrl.startsWith("data:image/webp")) {
          dataUrl = canvas.toDataURL("image/jpeg", quality);
        }
        resolve(dataUrl);
      };
      img.onerror = () => resolve(e.target?.result as string);
      img.src = e.target?.result as string;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const LEAK_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const LEAK_ROLE_LINE_RE = /^[ \t]*(?:user|model)[ \t]*$/;
const LEAK_PREAMBLE_LINE_RE = /^[ \t]*(?:(?:user|model)[ \t]+)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\./;
const LEAK_DIRECT_OPEN_INLINE_RE = /^[ \t]*<SYSTEM_MESSAGE>[ \t]*\[Message\b/;
const LEAK_DIRECT_OPEN_BARE_RE = /^[ \t]*<SYSTEM_MESSAGE>[ \t]*$/;
const LEAK_MESSAGE_HEADER_RE = /^[ \t]*\[Message\b/;
const LEAK_CLOSE_TAG = "</SYSTEM_MESSAGE>";

/**
 * Strips hallucinated `<SYSTEM_MESSAGE>` turn-boundary bleeds emitted by long-running models
 * (e.g. `user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] ... </SYSTEM_MESSAGE>`).
 * Preserves fenced code blocks and ordinary inline mentions of `<SYSTEM_MESSAGE>`.
 */
export function stripHallucinatedSystemMessages(raw: string): string {
  if (!raw || !raw.includes("<SYSTEM_MESSAGE>")) return raw;

  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (fenceChar) {
      out.push(line);
      const closeRe =
        fenceChar === "`"
          ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      i++;
      continue;
    }

    const fenceMatch = LEAK_FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      out.push(line);
      i++;
      continue;
    }

    let leakStart = -1;
    let sawOpenTag = false;

    if (LEAK_ROLE_LINE_RE.test(line)) {
      const next = lines[i + 1] ?? "";
      const next2 = lines[i + 2] ?? "";
      if (LEAK_PREAMBLE_LINE_RE.test(next)) {
        leakStart = i;
        i += 2;
      } else if (LEAK_DIRECT_OPEN_INLINE_RE.test(next)) {
        leakStart = i;
        sawOpenTag = true;
        i += 2;
      } else if (LEAK_DIRECT_OPEN_BARE_RE.test(next) && LEAK_MESSAGE_HEADER_RE.test(next2)) {
        leakStart = i;
        sawOpenTag = true;
        i += 3;
      }
    } else if (LEAK_PREAMBLE_LINE_RE.test(line)) {
      leakStart = i;
      i += 1;
    } else if (LEAK_DIRECT_OPEN_INLINE_RE.test(line)) {
      leakStart = i;
      sawOpenTag = true;
      i += 1;
    } else if (LEAK_DIRECT_OPEN_BARE_RE.test(line) && LEAK_MESSAGE_HEADER_RE.test(lines[i + 1] ?? "")) {
      leakStart = i;
      sawOpenTag = true;
      i += 2;
    }

    if (leakStart < 0) {
      out.push(line);
      i++;
      continue;
    }

    let linesSincePreamble = 0;
    let closed = false;
    while (i < lines.length) {
      const cur = lines[i]!;
      const closeIdx = cur.indexOf(LEAK_CLOSE_TAG);
      if (closeIdx >= 0) {
        const trailing = cur.slice(closeIdx + LEAK_CLOSE_TAG.length).trim();
        if (trailing) out.push(trailing);
        i++;
        closed = true;
        break;
      }
      if (!sawOpenTag) {
        if (LEAK_DIRECT_OPEN_INLINE_RE.test(cur) || LEAK_DIRECT_OPEN_BARE_RE.test(cur)) {
          sawOpenTag = true;
        } else {
          linesSincePreamble++;
          if (linesSincePreamble > 4 && cur.trim() !== "") {
            break;
          }
        }
      }
      i++;
    }

    while (out.length > 0 && out[out.length - 1]!.trim() === "" && (i >= lines.length || !closed)) {
      out.pop();
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function parseTurnContent(turn: Turn): { thinking: string; content: string } {
  let thinking = (turn.thinking || "").trim();
  let content = turn.content || "";

  if (content.includes("<think>")) {
    const match = content.match(/<think>([\s\S]*?)(?:<\/think>|$)/);
    if (match) {
      if (!thinking) {
        thinking = match[1].trim();
      }
      content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "").trim();
    }
  }
  content = stripHallucinatedSystemMessages(content);
  content = stripTransientStatusPrefix(content);
  return { thinking, content };
}
export function formatRelativeTime(dateStr: string | null, isZh: boolean): string {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  const diff = Date.now() - d.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return isZh ? "刚刚" : "just now";
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return isZh ? `${days} 天前` : `${days}d ago`;
  return d.toLocaleDateString();
}

export function formatExcerpt(raw: string): string {
  if (!raw) return "";
  let text = raw.trim();

  // If text is wrapped in or contains raw JSON line(s)
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const obj = JSON.parse(text);
      if (obj.content) {
        text = typeof obj.content === "string" ? obj.content : JSON.stringify(obj.content);
      } else if (obj.payload?.message) {
        text = obj.payload.message;
      } else if (obj.message?.content) {
        const mc = obj.message.content;
        text = typeof mc === "string" ? mc : JSON.stringify(mc);
      } else if (obj.type === "session_meta") {
        return "会话启动信息";
      }
    } catch (err) {
      logWebDiagIfUnexpected("turns:formatExcerpt", err, undefined, { ignoreSyntaxError: true });
    }
  }

  // Strip Antigravity & AI tool XML tags and leaked system-message blocks
  text = stripHallucinatedSystemMessages(text);
  text = text.replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g, "用户: $1");
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "");
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "");
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  text = text.replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, "");

  // If still raw session_meta JSON
  if (text.startsWith('{"timestamp"') && text.includes('"session_meta"')) {
    return "会话启动信息";
  }

  return text.trim();
}

export function normalizeEpochMs(val?: number | string | null): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e11 ? Math.round(val * 1000) : val;
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? Math.round(num * 1000) : num;
    }
    const parsed = new Date(val).getTime();
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed < 1e11 && parsed > 1_000_000_000 ? parsed * 1000 : parsed;
    }
  }
  return Date.now();
}

export function normalizeIsoTimestamp(iso?: string): string | undefined {
  if (!iso) return undefined;
  let d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  if (d.getFullYear() < 2000 && d.getTime() > 1_000_000_000) {
    d = new Date(d.getTime() * 1000);
  }
  return d.toISOString();
}

export function formatTurnTimestamp(iso?: string): { short: string; full: string } | null {
  const normalized = normalizeIsoTimestamp(iso);
  if (!normalized) return null;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const full = `${year}-${month}-${day} ${hms}`;
  const now = new Date();
  const isToday =
    year === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const isSameYear = year === now.getFullYear();
  const short = isToday ? hms : isSameYear ? `${month}-${day} ${hms}` : full;
  return { short, full };
}

export function formatTurnDuration(
  durationMs?: number,
  startedAtIso?: string,
  finishedAtIso?: string,
  isZh = true
): string | null {
  let ms = typeof durationMs === "number" && durationMs > 0 ? durationMs : 0;
  if (!ms && startedAtIso && finishedAtIso) {
    const sNorm = normalizeIsoTimestamp(startedAtIso);
    const fNorm = normalizeIsoTimestamp(finishedAtIso);
    const t1 = sNorm ? new Date(sNorm).getTime() : NaN;
    const t2 = fNorm ? new Date(fNorm).getTime() : NaN;
    if (!Number.isNaN(t1) && !Number.isNaN(t2) && t2 > t1) {
      ms = t2 - t1;
    }
  }
  if (!ms || ms <= 0 || ms > 7 * 24 * 3600 * 1000) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return isZh ? `${sec.toFixed(1)}秒` : `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (isZh) {
    return s > 0 ? `${m}分${s}秒` : `${m}分钟`;
  }
  return s > 0 ? `${m}m\u00A0${s}s` : `${m}m`;
}
