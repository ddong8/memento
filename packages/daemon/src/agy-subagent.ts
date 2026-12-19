/** Only a launch result can register a child. Command output often contains the parent's conversationId. */
export function isSubagentLaunch(content: string, pending: boolean): boolean {
  const body = content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, "").trimStart();
  return /^(?:Created the following subagent:|Subagent\s+[\da-f-]{8,64}\s+is running\b)/i.test(body) ||
    (pending && /^(?:Launched subagent\b|Subagent started\b|Conversation ID:|\{\s*["']conversationId["'])/i.test(body));
}

export type ChildStatus = "done" | "failed";

function hasPartialFraction(text: string): boolean {
  for (const match of text.matchAll(/(?:^|[^\d/])(\d+)\s*(?:\/|\bof\b)\s*(\d+)(?![/\d])/gi)) {
    const done = Number(match[1]);
    const total = Number(match[2]);
    if (total > 0 && done < total) return true;
  }
  return false;
}

function hasInProgressSignal(report: string): boolean {
  if (hasPartialFraction(report)) return true;
  const normalized = report
    .replace(/(?:0\s*(?:项|个|条)?|无|没有|暂无)\s*(?:未完成|待完成|剩余|遗留|pending|remaining)/gi, "")
    .replace(/(?:未完成|待完成|剩余|pending|remaining)\s*[:：]?\s*0\b/gi, "")
    .replace(/(?:下一步|接下来)\s*(?:无需|不用|不需要)/g, "");
  return /(?:还剩|剩余|下一步|接下来|仍在|正在|继续处理|尚未|未完成|待完成|进行中|\b(?:in progress|remaining|next step|still running|pending)\b)/i.test(normalized);
}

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
  // Without a protocol status, only an unambiguous whole-task report is terminal.
  // In particular "Completed 1 of 3" and "已完成代码修改" are ordinary progress,
  // while "44/44 通过", "0 项未完成", and "0 remaining" do not negate a completion summary.
  const report = message[2]!.replace(/<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
  if (hasInProgressSignal(report)) return { sender };
  const summary = line.replace(/^Worker\s+[^\s（(]+(?:[（(][^）)]*[）)])?\s*/i, "");
  if (/^(?:(?:subagent|task|audit)\s+)?(?:completed|finished|done|succeeded)(?:[.!。！]*$|[:：]\s*)/i.test(summary) ||
      /^(?:全部.{0,32}已(?:经)?(?:完成|完整落地)|全部(?:完成|完整落地)|已(?:经)?(?:全部完成|完成全部)|(?:子任务|子智能体|任务)已(?:经)?完成(?:[。！!]*$|[，,：:\s])|已(?:经)?完成[。！!]*$)/.test(summary)) {
    return { sender, status: "done" };
  }
  return { sender };
}

/** A reply without a status needs the child's final planner step, not a silence timeout. */
export function childFinalStep(step: Record<string, unknown>): ChildStatus | undefined {
  if (step.source !== "MODEL" || step.type !== "PLANNER_RESPONSE") return;
  if (step.status === "FAILED" || step.status === "ERROR" || step.status === "CANCELLED" || step.status === "CANCELED") return "failed";
  if (step.status === "DONE" && (!Array.isArray(step.tool_calls) || !step.tool_calls.length)) return "done";
}
