/**
 * Shared helpers & event contracts for inline Git Diff Review, Turn Checkpoints,
 * and explicit Cross-Agent Handoff inside /ask.
 */

import { isConcreteDevice } from "./devices";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const GIT_DIFF_OPEN_EVENT = "memento_open_git_diff";

/** Where the code-changes drawer (diff, terminal, PR) works: the code device, else the agent's, else the conversation's. */
export interface GitReviewTarget {
  deviceId: string;
  deviceName: string;
  cwd: string;
  canReview: boolean;
}

export function gitReviewTarget(input: {
  codeDevice: string;
  selectedDevice: string;
  cwd: string;
  conversation?: { device_id?: string | null; cwd?: string | null; config?: Record<string, unknown> | null } | null;
  devices: { device_id: string; name?: string | null }[];
}): GitReviewTarget {
  const conv = input.conversation;
  const convDev = conv?.device_id || (conv?.config?.device_id as string | undefined) || "";
  const deviceId = isConcreteDevice(input.codeDevice)
    ? input.codeDevice
    : isConcreteDevice(input.selectedDevice)
      ? input.selectedDevice
      : isConcreteDevice(convDev)
        ? convDev
        : "";
  const cwd = (input.cwd || conv?.cwd || (conv?.config?.cwd as string | undefined) || "").trim();
  const deviceName = deviceId ? input.devices.find((d) => d.device_id === deviceId)?.name || deviceId : "";
  return { deviceId, deviceName, cwd, canReview: Boolean(deviceId && cwd) };
}

export interface OpenGitDiffEventDetail {
  repoRoot?: string;
  baseRef?: string;
  targetRef?: string;
  checkpointId?: string;
  branch?: string;
  mode?: "diff" | "restore";
  /** Tab to open on (keyboard: ⌘J opens the terminal) */
  tab?: "diff" | "files" | "deliver" | "pr" | "terminal" | "preview";
}

export interface PickedPreviewElement {
  selector: string;
  tag: string;
  text: string;
  html: string;
  styles: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  pathname?: string;
}

export function formatCiFailurePrompt(
  pr: { number: number; title: string; headRefName?: string; url?: string },
  checkName: string,
  logText: string,
  isZh = true,
): string {
  const trimmed = logText.trim();
  const header = isZh
    ? `请帮我排查并修复 PR #${pr.number}（${pr.title}${pr.headRefName ? `，分支 \`${pr.headRefName}\`` : ""}）中失败的 CI 检查「${checkName}」：`
    : `Please diagnose and fix the failing CI check "${checkName}" on PR #${pr.number} (${pr.title}${pr.headRefName ? `, branch \`${pr.headRefName}\`` : ""}):`;
  const body = trimmed ? `\n\n失败日志片段：\n\`\`\`\n${trimmed}\n\`\`\`` : "";
  const footer = isZh
    ? "\n\n要求：定位根因、修复代码并本地复现验证测试通过，不要绕过或删掉测试。"
    : "\n\nPlease find the root cause, fix the code, and verify tests pass locally without skipping tests.";
  return `${header}${body}${footer}`;
}

export function formatPrCommentsPrompt(
  pr: { number: number; title: string; headRefName?: string },
  comments: Array<{ author?: string; path?: string; line?: number | null; body: string }>,
  isZh = true,
): string {
  const header = isZh
    ? `请处理 PR #${pr.number}（${pr.title}${pr.headRefName ? `，分支 \`${pr.headRefName}\`` : ""}）上的以下 Review 评论，逐条修改代码并自测确认：`
    : `Please address the following review comment(s) on PR #${pr.number} (${pr.title}):`;
  const items = comments.map((c, idx) => {
    const loc = c.path ? `${c.path}${c.line ? `:${c.line}` : ""}` : isZh ? "PR 讨论" : "PR comment";
    const who = c.author ? ` (@${c.author})` : "";
    return `${idx + 1}. [${loc}]${who}\n${c.body.trim()}`;
  });
  return `${header}\n\n${items.join("\n\n")}`;
}

export function formatPickedElementPrompt(el: PickedPreviewElement, note: string, isZh = true): string {
  const styleSummary = Object.entries(el.styles || {})
    .filter(([, v]) => v && v !== "0px" && v !== "none" && v !== "normal" && v !== "rgba(0, 0, 0, 0)")
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
  const title = isZh
    ? `请修改预览页面中选中的 UI 元素${el.pathname ? `（路由 \`${el.pathname}\`）` : ""}：`
    : `Please update the selected UI element in preview${el.pathname ? ` (route \`${el.pathname}\`)` : ""}:`;
  const parts = [
    title,
    `- 选择器：\`${el.selector}\`（\`<${el.tag}>\`，${el.rect.width}×${el.rect.height}px）`,
    ...(el.text ? [`- 文本内容：${el.text}`] : []),
    ...(styleSummary ? [`- 关键计算样式：\`${styleSummary}\``] : []),
    ...(el.html ? [`- HTML 片段：\n\`\`\`html\n${el.html}\n\`\`\``] : []),
    ...(note.trim() ? [`- 修改要求：${note.trim()}`] : []),
  ];
  return parts.join("\n");
}

export function formatWorkspaceFileCommentPrompt(
  path: string,
  line: number,
  lineText: string,
  note: string,
  isZh = true,
): string {
  return isZh
    ? `请查看并修改工作区文件 \`${path}:${line}\`：\n\`\`\`\n${lineText}\n\`\`\`\n修改意见：${note.trim()}`
    : `Please inspect and update workspace file \`${path}:${line}\`:\n\`\`\`\n${lineText}\n\`\`\`\nRequest: ${note.trim()}`;
}

export interface InlineDiffComment {
  id: string;
  path: string;
  line: number;
  side: "new" | "old";
  lineText: string;
  comment: string;
}

export interface HandoffModeOption {
  id: "claude" | "codex" | "antigravity" | "workbuddy" | "ai";
  label: string;
  enLabel: string;
  brandId?: "claude_code" | "codex" | "antigravity" | "workbuddy";
  accent: string;
  descZh: string;
  descEn: string;
}

export const HANDOFF_MODE_OPTIONS: HandoffModeOption[] = [
  {
    id: "claude",
    label: "Claude Code",
    enLabel: "Claude Code",
    brandId: "claude_code",
    accent: "#D97757",
    descZh: "深度重构、架构分析与长链路修改",
    descEn: "Deep refactoring & architecture work",
  },
  {
    id: "codex",
    label: "Codex",
    enLabel: "Codex",
    brandId: "codex",
    accent: "#10A37F",
    descZh: "精准补丁、严格 Code Review 与单测验证",
    descEn: "Targeted patches, review & tests",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    enLabel: "Antigravity",
    brandId: "antigravity",
    accent: "#3186FF",
    descZh: "多模态推理、全栈实现与端到端排查",
    descEn: "Full-stack implementation & debugging",
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    enLabel: "WorkBuddy",
    brandId: "workbuddy",
    accent: "#0EC7A8",
    descZh: "桌面协同与工具链路执行",
    descEn: "Desktop & workflow automation",
  },
  {
    id: "ai",
    label: "AI 编排",
    enLabel: "AI Orchestrator",
    accent: "#6366F1",
    descZh: "跨设备调度与全量记忆工具编排",
    descEn: "Cross-device & memory orchestration",
  },
];

export function handoffModeLabel(mode: string | undefined, isZh = true): string {
  const hit = HANDOFF_MODE_OPTIONS.find((m) => m.id === (mode || "").toLowerCase());
  if (hit) return isZh ? hit.label : hit.enLabel;
  return mode || (isZh ? "AI 编排" : "AI");
}

export function dispatchOpenGitDiff(detail: OpenGitDiffEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenGitDiffEventDetail>(GIT_DIFF_OPEN_EVENT, { detail }));
}

/**
 * Unwraps FastAPI error strings like `API 504: {"detail":"..."}` into clean human-readable text.
 */
export function formatApiError(err: unknown, fallback = "请求失败，请稍后重试"): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const match = /^API\s+\d+:\s*([\s\S]+)$/.exec(trimmed);
  const body = match ? match[1]!.trim() : trimmed;
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as { detail?: unknown; error?: unknown; message?: unknown };
      const msg = parsed.detail ?? parsed.error ?? parsed.message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
      if (Array.isArray(msg) && msg.length > 0) {
        const first = msg[0] as { msg?: unknown };
        if (typeof first?.msg === "string" && first.msg.trim()) return first.msg.trim();
      }
    } catch (diagErr) {
      logWebDiagIfUnexpected("git-review:formatApiError", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }
  return body || fallback;
}

/**
 * Formats anchored inline diff review comments (`file:line`) into a clean,
 * structured prompt that any coding agent can apply directly.
 */
export function formatInlineReviewPrompt(
  comments: readonly InlineDiffComment[],
  opts?: { branch?: string; baseRef?: string; targetRef?: string; isZh?: boolean },
): string {
  const valid = comments.filter((c) => c.path.trim() && c.comment.trim());
  if (valid.length === 0) return "";
  const isZh = opts?.isZh ?? true;
  const scope =
    opts?.baseRef && opts?.targetRef && opts.targetRef !== "WORKING_TREE"
      ? `${opts.baseRef} -> ${opts.targetRef}`
      : opts?.branch
        ? `分支 ${opts.branch} 当前工作区`
        : "当前工作区";

  const lines: string[] = isZh
    ? [
        `请根据以下 ${valid.length} 条逐行代码审阅意见直接修改代码（范围：${scope}）：`,
        "",
      ]
    : [
        `Please update the code according to the following ${valid.length} inline diff review comments (scope: ${scope}):`,
        "",
      ];

  valid.forEach((c, idx) => {
    const sideTag = c.side === "old" ? (isZh ? "旧行" : "old line") : (isZh ? "行" : "line");
    const snippet = c.lineText.trim().slice(0, 140);
    lines.push(`${idx + 1}) ${c.path}:${c.line}（${sideTag}）`);
    if (snippet) {
      lines.push(`   代码片段：\`${snippet.replace(/`/g, "'")}\``);
    }
    lines.push(`   ${isZh ? "修改意见" : "Comment"}：${c.comment.trim()}`);
  });

  lines.push("");
  lines.push(
    isZh
      ? "改完后请简述每条意见的修改位置并跑相关检查确认无误。"
      : "After applying all changes, briefly summarize each edit and run relevant checks.",
  );
  return lines.join("\n");
}
