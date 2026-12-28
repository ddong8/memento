import type { IconName } from "@/components/aurora/Icon";
import { getApiBase } from "@/lib/api-client";
import type { ChatAttachment, ChatAttachmentKind, Turn } from "@/lib/ask/turns";
import { sanitizeSafeHref } from "@/lib/safe-url";

/** Fast check for simple user prompts that need no full micromark/remark AST pass. */
export const PLAIN_USER_TEXT_UNSAFE_RE =
  /[`*_~$[\]#<>|\\]|https?:\/\/|^\s*[-+•·]\s|^\s*\d+[.)]\s|(?:^|[\s"'(])(?:\/|[a-zA-Z]:[/\\])\S+\.\w{2,5}/m;

/** Formats thinking elapsed seconds concisely (`11.8s`, `12m 05s`, `1h 02m 05s`). */
export function formatThinkingElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSec = Math.floor(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

export function userAttachmentStyle(kind: ChatAttachmentKind): { icon: IconName; label: string; fg: string; bg: string } {
  switch (kind) {
    case "audio":
      return { icon: "music", label: "音频", fg: "var(--aurora-success)", bg: "var(--aurora-success-soft)" };
    case "video":
      return { icon: "film", label: "视频", fg: "var(--aurora-info)", bg: "var(--aurora-info-soft)" };
    case "document":
      return { icon: "file_text", label: "文档", fg: "var(--aurora-danger)", bg: "var(--aurora-danger-soft)" };
    case "text":
      return { icon: "code", label: "文本", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
    case "archive":
      return { icon: "box", label: "压缩包", fg: "var(--aurora-warn)", bg: "var(--aurora-warn-soft)" };
    case "image":
      return { icon: "image", label: "图片", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
    default:
      return { icon: "paperclip", label: "附件", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
  }
}

export function resolveAttachmentHref(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/api/")) {
    const safePath = sanitizeSafeHref(trimmed);
    if (!safePath) return "";
    const base = getApiBase().replace(/\/+$/, "");
    return sanitizeSafeHref(base ? `${base}${safePath}` : safePath);
  }
  return sanitizeSafeHref(trimmed);
}

export function downloadAttachmentHref(att: ChatAttachment): string {
  const base = resolveAttachmentHref(att.url);
  if (!base) return "";
  if (base.startsWith("blob:")) return base;
  const sep = base.includes("?") ? "&" : "?";
  return sanitizeSafeHref(`${base}${sep}download=1&name=${encodeURIComponent(att.name || "attachment")}`);
}

export function cleanUserMessage(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(
      /^\[只在这里改代码\] 代码在「[^\n]+」上[\s\S]*?(?:不要在这台执行机上安装依赖、跑测试或构建。(?:\s*\r?\n-{3,}\s*(?:\r?\n+|$))?|\r?\n-{3,}\s*(?:\r?\n+|$))\s*/g,
      "",
    )
    .replace(/^【用户上传了图片[\s\S]*?提示:[^\n]*\n*/g, "")
    .replace(/【用户上传了图片[\s\S]*?】/g, "")
    .replace(/^【用户上传了附件[\s\S]*?提示:[^\n]*(?:\n注意:[^\n]*(?:\n```[\s\S]*?```)?)?\n*/g, "")
    .replace(/^【用户附加文件(?:\s*#\d+)?:[\s\S]*?(?:```[\s\S]*?```|说明:[^\n]*)\n*/g, "")
    .replace(
      /(?:^|\n)[ \t]*(?:(?:user|model)[ \t]*\n)?[ \t]*(?:(?:user|model)[ \t]+)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/g,
      "\n",
    )
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
}

/** Extracts streaming stdout from agent tool calls when top-level turn content is still empty. */
export function extractLiveAgentStdout(turn: Turn): string {
  if (turn.content && turn.content.trim().length > 0) return "";
  if (!turn.toolCalls || turn.toolCalls.length === 0) return "";
  const parts: string[] = [];
  for (const call of turn.toolCalls) {
    const act = call.result?.action || (call.args?.action as string) || (call.name === "run_on_device" ? "shell" : call.name);
    const bin = ((call.args?.binary as string) || call.binary || call.result?.binary || "").toLowerCase();
    const isAgentCall = act === "agent" || bin.length > 0;
    if (isAgentCall && call.result?.stdout?.trim()) {
      parts.push(call.result.stdout);
    }
  }
  return parts.join("\n\n");
}

export function computeTurnDurationSec(turn: Turn, prevUserCreatedAt?: string): number {
  if (turn.duration_ms) return turn.duration_ms / 1000;
  const startRaw = turn.started_at || prevUserCreatedAt;
  if (startRaw && turn.created_at) {
    return (new Date(turn.created_at).getTime() - new Date(startRaw).getTime()) / 1000;
  }
  return 0;
}

export function formatReplySpeedLabel(
  contentCharCount: number,
  durSec: number,
  isCurrentlyStreaming: boolean,
  isZh: boolean,
): string {
  if (isCurrentlyStreaming || durSec <= 0.5 || contentCharCount <= 20) return "";
  const rate = Math.round(contentCharCount / durSec);
  return isZh ? `约\u00A0${rate}\u00A0字/秒` : `~${rate}\u00A0char/s`;
}

export function formatModelBadgeName(rawName: string): string {
  const lower = rawName.toLowerCase();
  if (lower === "antigravity") return "Antigravity";
  if (lower === "claude" || lower === "claude_code") return "Claude Code";
  if (lower === "codex") return "Codex";
  if (lower === "gemini" || lower === "gemini_cli") return "Gemini CLI";
  if (lower === "workbuddy") return "WorkBuddy";
  return rawName;
}
