/** Only a launch result can register a child. Command output often contains the parent's conversationId. */
export function isSubagentLaunch(content: string, pending: boolean): boolean {
  const body = content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, "").trimStart();
  return /^(?:Created the following subagent:|Subagent\s+[\da-f-]{8,64}\s+is running\b)/i.test(body) ||
    (pending && /^(?:Launched subagent\b|Subagent started\b|Conversation ID:|\{\s*["']conversationId["'])/i.test(body));
}

export type ChildStatus = "done" | "failed";

/** A sender can also post progress. Parse the envelope before considering a terminal report.
 * Arbitrary report text (e.g. "0 errors", onHttpError, test names) is never a failure signal. */
export function subagentMessage(content: string): { sender: string; status?: ChildStatus } | undefined {
  const message = /(?:^|\n)\s*\[Message\]\s+([^\n]*?)\bcontent=([\s\S]*)/i.exec(content);
  if (!message) return;
  const sender = /(?:^|\s)sender=([^\s\]]+)/.exec(message[1]!)?.[1];
  if (!sender) return;
  const header = /(?:^|\s)status=(\w+)/i.exec(message[1]!)?.[1];
  const line = message[2]!.trim().split("\n", 1)[0]!.replace(/^[#*\s]+/, "");
  const status = header ?? /^(?:subagent\s+)?status\s*:\s*(\w+)/i.exec(line)?.[1];
  if (status) {
    if (/^(?:error|failed|terminated|killed|cancelled|canceled|timeout|timed_out)$/i.test(status)) return { sender, status: "failed" };
    if (/^(?:done|success|succeeded|completed|finished)$/i.test(status)) return { sender, status: "done" };
    return { sender };
  }
  if (/^(?:(?:subagent|task|worker\s+\S+)\s+)?(?:failed|terminated|killed|cancelled|canceled|timed out|timeout)\b|^(?:子任务|子智能体|任务)?(?:执行失败|已取消|已终止|已超时)/i.test(line)) {
    return { sender, status: "failed" };
  }
  if (/^(?:进度|正在|progress\b)|(?:仍在|正在|接下来|继续处理|已完成第.{1,8}[项步阶段]|已完成\s*\d+\s*\/\s*\d+|completed step\b|in progress)/i.test(line)) return { sender };
  if (/^(?:(?:subagent|task|audit|worker\s+\S+)\s+)?(?:completed|finished|done|succeeded)\b|^(?:Worker\s+\S+.{0,60}?)?(?:全部.{0,20})?已(?:经)?(?:全部)?(?:完成|完整落地)/i.test(line)) {
    return { sender, status: "done" };
  }
  return { sender };
}

/** A reply without a status needs the child's final planner step, not a silence timeout. */
export function childFinalStep(step: Record<string, unknown>): ChildStatus | undefined {
  if (step.source !== "MODEL" || step.type !== "PLANNER_RESPONSE") return;
  if (step.status === "FAILED" || step.status === "ERROR" || step.status === "CANCELLED") return "failed";
  if (step.status === "DONE" && (!Array.isArray(step.tool_calls) || !step.tool_calls.length)) return "done";
}
