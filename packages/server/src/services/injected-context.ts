// Text in a session's user messages that the user didn't type: agents' own injected instructions and the context
// Memento sends ahead of a question. Kept out of the conversation, titles and the user's words.

/**
 * A user-role message an agent writes into its own session, not something the user typed: Codex puts the
 * AGENTS.md it loads ("# AGENTS.md instructions" + <INSTRUCTIONS>, which is where Memento writes the profile) and its
 * environment as user messages; session syncs showed them as the user's bubble (2026-12-09).
 */
const AGENT_INJECTED_RE =
  /^\s*(?:#\s*AGENTS\.md instructions\b|【完成守门员交付前拦截】|<(?:user_instructions|INSTRUCTIONS|environment_context|recommended_plugins|turn_aborted|skills_instructions|permissions instructions|task-notification|local-command-caveat|local-command-stdout)>|<command-args>\s*<\/command-args>\s*$)/i;

export function isAgentInjectedMessage(content: string | null | undefined): boolean {
  return AGENT_INJECTED_RE.test(content || "");
}

/** Memento's context for an agent (mind resonance, device environment, reply rules, blueprint hints, task folder). */
const MEMENTO_CONTEXT_TAG_RE = /^\s*<memento_context>[\s\S]*?<\/memento_context>\s*/;
const MEMENTO_CONTEXT_HEAD_RE = /^(?:【心领神会·|【目标设备就绪环境指纹画像】|【回复约束|\[架构心智指引\]|\[业务心智指引\]|【工作目录】本任务的工作目录)/;
/** Remote source-exec instructions prepended on executor devices (packages/daemon/src/source-exec.ts). */
const SOURCE_EXEC_HINT_RE =
  /^\s*\[只在这里改代码\] 代码在「[^\n]+」上[\s\S]*?(?:不要在这台执行机上安装依赖、跑测试或构建。(?:\s*\r?\n-{3,}\s*(?:\r?\n+|$))?|\r?\n-{3,}\s*(?:\r?\n+|$))\s*/;
/** Image/attachment headers prepended for local agents (chat-images.ts / chat-attachments.ts). */
const UPLOADED_IMAGE_NOTE_RE =
  /^\s*【用户上传了图片\s*#\d+】\r?\n本地文件路径:\s*[^\n]+\r?\n提示:\s*[^\n]*(?:\r?\n+|$)/;
const UPLOADED_ATTACHMENT_NOTE_RE =
  /^\s*【用户上传了附件\s*#\d+（[^）\n]+）】\r?\n文件名:\s*[^\n]+\r?\n本地文件路径:\s*[^\n]+\r?\n提示:\s*[^\n]*(?:\r?\n注意:\s*[^\n]*(?:\r?\n```[\s\S]*?```)?)?(?:\r?\n+|$)/;
const INLINE_ATTACHMENT_NOTE_RE =
  /^\s*【用户附加文件(?:\s*#\d+)?:\s*[^\n]+】\r?\n(?:```[\s\S]*?```|说明:\s*[^\n]*)(?:\r?\n+|$)/;

const LEADING_WRAPPER_RES = [
  MEMENTO_CONTEXT_TAG_RE,
  SOURCE_EXEC_HINT_RE,
  UPLOADED_IMAGE_NOTE_RE,
  UPLOADED_ATTACHMENT_NOTE_RE,
  INLINE_ATTACHMENT_NOTE_RE,
];

/**
 * The user's own text, without the context Memento sent ahead of it. Agents without a system prompt of their own
 * (WorkBuddy, ACP agents) get it in the same message as the question: wrapped in <memento_context> since 1.0.197;
 * before that as plain paragraphs, each block starting with a known heading and the mind-resonance block ending with
 * "心领神会行动要求：…", so everything up to the last such paragraph is context and the rest is the question.
 * Also strips Memento-prepended media/attachment notes and remote source-exec hints so session sync deduplicates
 * reliably against Memento's own user turn.
 */
export function stripMementoContext(content: string): string {
  let cur = content;
  for (let pass = 0; pass < 24; pass++) {
    let changed = false;
    for (const re of LEADING_WRAPPER_RES) {
      const next = cur.replace(re, "");
      if (next !== cur) {
        cur = next;
        changed = true;
      }
    }
    const trimmed = cur.trimStart();
    if (MEMENTO_CONTEXT_HEAD_RE.test(trimmed)) {
      const paras = trimmed.split(/\r?\n{2,}/);
      let last = -1;
      paras.forEach((p, i) => {
        const pt = p.trimStart();
        if (MEMENTO_CONTEXT_HEAD_RE.test(pt) || pt.startsWith("心领神会行动要求：")) last = i;
      });
      if (last >= 0) {
        cur = paras.slice(last + 1).join("\n\n");
        changed = true;
      }
    }
    if (!changed) break;
  }
  return cur;
}
