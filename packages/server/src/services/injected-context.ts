// Text in a session's user messages that the user didn't type: agents' own injected instructions and the context
// Memento sends ahead of a question. Kept out of the conversation, titles and the user's words.

/**
 * A user-role message an agent writes into its own session, not something the user typed: Codex puts the
 * AGENTS.md it loads ("# AGENTS.md instructions" + <INSTRUCTIONS>, which is where Memento writes the profile) and its
 * environment as user messages; session syncs showed them as the user's bubble (2026-12-09).
 */
const AGENT_INJECTED_RE =
  /^\s*(?:#\s*AGENTS\.md instructions\b|<(?:user_instructions|INSTRUCTIONS|environment_context|recommended_plugins|turn_aborted|skills_instructions|permissions instructions)>)/i;

export function isAgentInjectedMessage(content: string | null | undefined): boolean {
  return AGENT_INJECTED_RE.test(content || "");
}

/** Memento's context for an agent (mind resonance, device environment, reply rules, blueprint hints, task folder). */
const MEMENTO_CONTEXT_TAG_RE = /^\s*<memento_context>[\s\S]*?<\/memento_context>\s*/;
const MEMENTO_CONTEXT_HEAD_RE = /^(?:【心领神会·|【目标设备就绪环境指纹画像】|【回复约束|\[架构心智指引\]|\[业务心智指引\]|【工作目录】本任务的工作目录)/;

/**
 * The user's own text, without the context Memento sent ahead of it. Agents without a system prompt of their own
 * (WorkBuddy, ACP agents) get it in the same message as the question: wrapped in <memento_context> since 1.0.197;
 * before that as plain paragraphs, each block starting with a known heading and the mind-resonance block ending with
 * "心领神会行动要求：…", so everything up to the last such paragraph is context and the rest is the question.
 */
export function stripMementoContext(content: string): string {
  const untagged = content.replace(MEMENTO_CONTEXT_TAG_RE, "");
  if (untagged !== content) return untagged;
  const s = content.trimStart();
  if (!MEMENTO_CONTEXT_HEAD_RE.test(s)) return content;
  const paras = s.split(/\n{2,}/);
  let last = -1;
  paras.forEach((p, i) => {
    const pt = p.trimStart();
    if (MEMENTO_CONTEXT_HEAD_RE.test(pt) || pt.startsWith("心领神会行动要求：")) last = i;
  });
  return paras.slice(last + 1).join("\n\n");
}
