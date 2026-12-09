// The context Memento sends ahead of a question to agents without a system prompt of their own (WorkBuddy, ACP
// agents): wrapped so it can be told apart from what the user typed. The server strips it the same way
// (packages/server/src/services/injected-context.ts).

export function wrapMementoContext(context: string, prompt: string): string {
  return `<memento_context>\n${context}\n</memento_context>\n\n${prompt}`;
}

const TAG_RE = /^\s*<memento_context>[\s\S]*?<\/memento_context>\s*/;
const HEAD_RE = /^(?:【心领神会·|【目标设备就绪环境指纹画像】|【回复约束|\[架构心智指引\]|\[业务心智指引\]|【工作目录】本任务的工作目录)/;

/** The user's text without Memento's context: the tagged block, or (older sessions) the paragraphs up to the last one that starts a known block. */
export function stripMementoContext(text: string): string {
  const untagged = text.replace(TAG_RE, "");
  if (untagged !== text) return untagged;
  const s = text.trimStart();
  if (!HEAD_RE.test(s)) return text;
  const paras = s.split(/\n{2,}/);
  let last = -1;
  paras.forEach((p, i) => {
    const pt = p.trimStart();
    if (HEAD_RE.test(pt) || pt.startsWith("心领神会行动要求：")) last = i;
  });
  return paras.slice(last + 1).join("\n\n");
}
