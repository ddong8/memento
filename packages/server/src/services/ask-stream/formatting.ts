// Ask stream SSE frame formatting, stderr noise filtering, session id resolution & result summary helpers.
import type { AskStreamEvent } from "@memento/core";

import { cleanSessionId, reportedSessionId } from "../agent-ids";
import { USAGE_LIMIT } from "../agent-limits";
import { extractRealAssistantContent } from "../ask-store";
import { stripHallucinatedSystemMessages } from "../reply-sanitize";

export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** Formats a contract-checked `@memento/core` `AskStreamEvent` as a single SSE data frame. */
export function formatAskSseFrame(event: AskStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export type { AskStreamEvent };

export const SESSION_GONE = ["No conversation found", "session not found", "not found", "expired", "does not exist"];
export const CHUNK_COALESCE_MS = 20;
export const MAX_TASK_EVENTS = 800;
export const MAX_COALESCE_CHARS = 32_768;

export const TRANSIENT_LINE_RE =
  /^(?:(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[(?:后台任务|模型思考|等待用户|工具|任务在后台)[^\]]*\]|\[STATUS_STILL_RUNNING:[^\]]*\])/;

const STDERR_NOISE_RE = new RegExp(
  [
    "^\\s*npm\\s+(?:warn|WARN|notice|NOTICE)\\b.*",
    "^\\s*\\(node:\\d+\\)\\s+(?:\\[\\w+\\]\\s+)?(?:ExperimentalWarning|DeprecationWarning|Warning)\\b.*",
    "^\\s*\\(Use `node --trace-warnings \\.\\.\\.` to show where the warning was created\\)",
    "^\\s*Debugger attached\\..*",
    "^\\s*Waiting for the debugger to disconnect\\..*",
    "^\\s*Browserslist: caniuse-lite is outdated\\..*",
    "^\\s*(?:To|From)\\s+https?://.*",
    "^\\s*\\*\\s+\\[(?:new branch|new tag|branch)\\]\\s+.*",
    "^\\s*Switched to (?:a new )?branch\\s+.*",
    "^\\s*Already on\\s+.*",
    "^\\s*session id:\\s*[0-9a-fA-F-]+\\s*$",
  ]
    .map((p) => `(?:${p})`)
    .join("|"),
  "i",
);

export function cleanStderrNoise(stderr: string): string {
  if (!stderr) return "";
  return stderr
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return Boolean(trimmed) && !STDERR_NOISE_RE.test(trimmed);
    })
    .join("\n")
    .trim();
}

export function cleanAgentSummaryCore(text: string): string {
  if (!text) return "";
  const sanitized = stripHallucinatedSystemMessages(text);
  const lines = sanitized.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (!TRANSIENT_LINE_RE.test(trimmed)) {
      start = i;
      break;
    }
  }
  if (start === -1) return sanitized.replace(/\r\n/g, "\n").trim();
  return lines
    .slice(start)
    .filter((l) => !l.trim().startsWith("[STATUS_STILL_RUNNING:"))
    .join("\n")
    .trim();
}

export function continuedNoteCore(compactedFrom?: string | null, nextSessionId?: string | null): string {
  if (!compactedFrom || !nextSessionId || nextSessionId === compactedFrom) return "";
  return `\n\n> 🔀 已新开会话 \`${nextSessionId.slice(0, 8)}\`，接续自 \`${compactedFrom.slice(0, 8)}\`。`;
}

export function nextSession(
  result: Record<string, unknown> | null,
  curSession?: string | null,
  origSession?: string | null,
  binary?: string | null,
): string | null {
  if (!result) return cleanSessionId(curSession, binary) ?? cleanSessionId(origSession, binary);
  const asked = new Set([curSession, origSession].filter((s): s is string => Boolean(s)));
  const reported =
    cleanSessionId(result.session_id, binary) ??
    reportedSessionId(typeof result.stderr === "string" ? result.stderr : null, binary);
  const errors = `${result.error ?? ""}\n${result.stderr ?? ""}`;
  const gone = asked.size > 0 && SESSION_GONE.some((s) => errors.includes(s));
  if (reported && !(gone && asked.has(reported))) return reported;
  if (gone) return "";
  if (result.status === "failed") return null;
  return cleanSessionId(curSession, binary) ?? cleanSessionId(origSession, binary);
}

export function mergeLiveEvent(list: Record<string, unknown>[], ev: Record<string, unknown>): void {
  if (ev.kind === "tool" && typeof ev.id === "string" && ev.id) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.kind === "tool" && list[i]?.id === ev.id) {
        list[i] = { ...list[i], ...ev };
        return;
      }
    }
  }
  if (ev.kind === "thinking" && ev.id == null && typeof ev.text === "string" && ev.text) {
    const prev = list[list.length - 1];
    if (prev && prev.kind === "thinking" && prev.id == null && prev.subagent_id === ev.subagent_id && typeof prev.text === "string") {
      list[list.length - 1] = { ...prev, text: prev.text + ev.text };
      return;
    }
  }
  list.push(ev);
  if (list.length > MAX_TASK_EVENTS) list.splice(0, list.length - MAX_TASK_EVENTS);
}

export function stripImagesAndSystemPrompt(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "system_prompt_append") continue;
    if (k === "images") {
      if (Array.isArray(v)) out[k] = v.map((_, i) => `<image attachment ${i + 1}>`);
      continue;
    }
    if (k === "attachments") {
      if (Array.isArray(v)) {
        out[k] = v.map((item) => {
          if (!item || typeof item !== "object") return item;
          const a = item as Record<string, unknown>;
          return { id: a.id, name: a.name, disk_name: a.disk_name, mime: a.mime, size: a.size, kind: a.kind };
        });
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function formatSummaryText(
  resultDict: Record<string, unknown> | null,
  streamError: string | null,
  streamedText: string,
  action: "agent" | "shell",
  binary: string,
  compactedFrom: string | null | undefined,
  finalSid: string | null,
  helpers?: {
    cleanSummary?: (text: string) => string;
    formatContinuedNote?: (from?: string | null, next?: string | null) => string;
  },
): string {
  const cleanSummary = helpers?.cleanSummary ?? cleanAgentSummaryCore;
  const formatNote = helpers?.formatContinuedNote ?? continuedNoteCore;
  let answer = "";
  if (resultDict) {
    const rawStdout =
      typeof resultDict.stdout === "string" && resultDict.stdout.trim()
        ? resultDict.stdout
        : streamedText || (typeof resultDict.stdout === "string" ? resultDict.stdout : "");
    const stdout = extractRealAssistantContent(
      rawStdout,
      Array.isArray(resultDict.events) ? resultDict.events : [],
    );
    const stderrClean = cleanStderrNoise(typeof resultDict.stderr === "string" ? resultDict.stderr : "");
    const status = String(resultDict.status || "");
    const exitCode = typeof resultDict.exit_code === "number" ? resultDict.exit_code : null;
    const errMsg =
      String(resultDict.error || "").trim() ||
      stderrClean ||
      (exitCode !== null && exitCode !== 0 ? `退出码 ${exitCode}` : "") ||
      "任务异常结束";

    const nonEmptyLines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const isOnlyToolCalls =
      action === "agent" &&
      nonEmptyLines.length > 0 &&
      nonEmptyLines.every((l) => l.startsWith("[Tool:") || l.startsWith("⚡ [") || l.startsWith("[Tool "));

    if (resultDict.error_type === USAGE_LIMIT) {
      const toolName =
        ({
          claude: "Claude Code",
          codex: "Codex",
          antigravity: "Antigravity",
          workbuddy: "WorkBuddy",
          cursor: "Cursor",
          gemini: "Gemini CLI",
          opencode: "OpenCode",
          kiro: "Kiro",
          copilot: "GitHub Copilot",
        } as Record<string, string>)[binary] ?? binary;
      const note = `⛔ ${toolName} 的额度已用完（${errMsg}），这一步没做完。额度恢复后发送“继续”接着做。`;
      const before = stdout ? cleanSummary(stdout.replace(errMsg, "")).trim() : "";
      answer = before ? `${before}\n\n> ${note}` : note;
    } else if (status === "failed") {
      answer = action === "agent" && stdout ? `${cleanSummary(stdout)}\n\n> ❌ *[任务执行遇到错误: ${errMsg}]*` : `❌ ${errMsg}`;
    } else if (status === "timeout" || exitCode === 124) {
      const timeoutNote =
        typeof resultDict.error === "string" && resultDict.error.trim()
          ? resultDict.error.trim()
          : "任务执行耗时较长触发安全保护中断，已记录上述排查过程。请发送“继续”以获取完整结论";
      answer = stdout
        ? `${cleanSummary(stdout)}\n\n> ⚠️ ${timeoutNote}`
        : `⚠️ 任务执行超时（${errMsg.slice(0, 100)}）。您可以发送“继续”继续获取结果。`;
    } else if (status === "still_running") {
      answer = stdout ? `${cleanSummary(stdout)}\n\n> ⏳ *[智能体结束时还有它启动的后台任务没有跑完]*` : "⏳ 智能体结束时还有它启动的后台任务没有跑完。";
    } else if (action === "agent" && stdout) {
      answer = isOnlyToolCalls
        ? `${stdout}\n\n> 💡 *[阶段工具排查已完成，正在生成结论。如未显示完整回复，请发送“继续”]*`
        : cleanSummary(stdout) || `✅ ${binary.charAt(0).toUpperCase() + binary.slice(1)} 任务在设备上执行完毕。`;
    } else if (stdout) {
      answer = action === "shell" ? `\`\`\`\n${stdout}\n\`\`\`` : cleanSummary(stdout);
    } else if (status === "succeeded" || exitCode === 0) {
      if (stderrClean && SESSION_GONE.some((s) => stderrClean.includes(s))) {
        answer = `⚠️ 历史会话未在设备上找到或已过期（${stderrClean.slice(0, 120)}）。已自动为您重置会话，请重新提问。`;
      } else if (stderrClean) {
        answer = `⚠️ 任务执行完成但无输出（${stderrClean.slice(0, 120)}）。`;
      } else {
        answer = `✅ ${binary.charAt(0).toUpperCase() + binary.slice(1)} 任务在设备上执行完毕。`;
      }
    } else {
      answer = `⚠️ 任务执行完成（${errMsg.slice(0, 100)}）。`;
    }
  } else if (streamError) {
    answer = `❌ ${streamError}`;
  } else if (streamedText.trim()) {
    answer = cleanSummary(streamedText);
  } else {
    answer = "任务执行结束。";
  }
  return answer + formatNote(compactedFrom, finalSid);
}
