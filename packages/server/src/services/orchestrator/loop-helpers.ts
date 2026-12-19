// Prompt assembly, overflow-resilient LLM call, completion guard check & fallback synthesis for runAgentLoop.
import { randomUUID } from "node:crypto";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { callChatCompletion, streamChatCompletion } from "../ai-provider";
import { evaluateAskCompletionGuard, recordServerGuardEvent } from "../guard-service";
import { cleanGuardrailOutput, renderMindResonanceMarkdown, senseResonance } from "../mind-resonance-service";
import { compactLoopMessages, isContextOverflowError } from "../orchestrator-context";
import { getPublishedProfileContent } from "../profile-read";
import { ORCHESTRATOR_SYSTEM_PROMPT, type AgentLoopEvent } from "./schemas";
import type { ParsedToolCall } from "./tool-executor";

export async function buildOrchestratorSystemParts(
  deps: Deps,
  user: UserRow,
  opts: { question: string; project?: string | null; liveRules?: string[] | null },
): Promise<string[]> {
  const { db, settings } = deps;
  const redis = deps.redis();
  const sysParts = [ORCHESTRATOR_SYSTEM_PROMPT];
  const prof = await getPublishedProfileContent(db, redis, user).catch(() => null);
  if (prof) sysParts.push(`\n## 关于当前用户（常驻画像，请始终遵守）\n${prof}`);
  try {
    const res = await senseResonance(db, redis, user, { query: opts.question, project: opts.project ?? null, action: "agent", settings });
    const md = renderMindResonanceMarkdown(res, opts.liveRules);
    if (md) sysParts.push(`\n${md}`);
  } catch (diagErr) {
    logServerDiagIfUnexpected("orchestrator.runAgentLoop.L1041", diagErr);
  }
  sysParts.push(`\n当前 UTC 时间：${new Date().toISOString()}`);
  return sysParts;
}

export function buildUserTurnMessage(questionText: string, images?: string[]): Record<string, unknown> {
  if (!images?.length) return { role: "user", content: questionText };
  const parts: Record<string, unknown>[] = [{ type: "text", text: questionText }];
  for (const img of images.slice(0, 6)) {
    if (img.startsWith("data:image/") || img.startsWith("http://") || img.startsWith("https://")) {
      parts.push({ type: "image_url", image_url: { url: img } });
    }
  }
  return { role: "user", content: parts };
}

export async function callLoopWithOverflowRetry(
  deps: Deps,
  user: UserRow,
  messages: Record<string, unknown>[],
  tools: Record<string, unknown>[],
  model?: string | null,
): Promise<{ data: Record<string, unknown>; messages: Record<string, unknown>[] }> {
  const { settings } = deps;
  const redis = deps.redis();
  let cur = compactLoopMessages(messages);
  try {
    const [data] = await callChatCompletion(settings, redis, cur, {
      tools,
      temperature: 0.3,
      maxTokens: 3500,
      timeoutSec: 150,
      background: false,
      user,
      model,
    });
    return { data, messages: cur };
  } catch (e) {
    if (!isContextOverflowError(e)) throw e;
    cur = compactLoopMessages(cur, 32_000);
    const [data] = await callChatCompletion(settings, redis, cur, {
      tools,
      temperature: 0.3,
      maxTokens: 2500,
      timeoutSec: 150,
      background: false,
      user,
      model,
    });
    return { data, messages: cur };
  }
}

export function parseModelToolCalls(toolCalls: Record<string, unknown>[]): ParsedToolCall[] {
  return toolCalls.map((tc) => {
    const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
    const name = String(fn.name ?? "");
    let args: Record<string, unknown> = {};
    try {
      const parsed = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : fn.arguments;
      if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
    } catch (diagErr) {
      logServerDiagIfUnexpected("orchestrator.parsedCalls.L1198", diagErr, undefined, { ignoreSyntaxError: true });
    }
    return { id: String(tc.id ?? randomUUID()), name, args };
  });
}

export function checkOrchestratorCompletionGuard(
  deps: Deps,
  user: UserRow,
  opts: {
    candidate: string;
    toolCallsSaved: Record<string, unknown>[];
    completionGuardOn: boolean;
    guardRetried: boolean;
    canRetry: boolean;
    conversationId?: string | null;
    project?: string | null;
    messages: Record<string, unknown>[];
  },
): { retry: boolean } {
  if (!opts.completionGuardOn || opts.toolCallsSaved.length === 0) return { retry: false };
  const evalRes = evaluateAskCompletionGuard(opts.candidate, opts.toolCallsSaved);
  if (!evalRes) return { retry: false };
  if (evalRes.blocked && !opts.guardRetried && opts.canRetry) {
    void recordServerGuardEvent(deps.db, user.id, {
      tool: "memento_ask",
      sessionId: opts.conversationId,
      outcome: evalRes.outcome,
      blocked: true,
      followup: false,
      deploy: evalRes.deploy,
      claim: evalRes.claim,
      check: evalRes.check,
      cwd: opts.project,
    });
    opts.messages.push({ role: "assistant", content: opts.candidate });
    opts.messages.push({
      role: "user",
      content:
        "【完成核查拦截】你刚才声称任务已完成/已生效，但本轮设备执行记录中尚无成功的验证步骤（或存在失败的命令）。请先补充一条实际的验证命令确认生效，或在最终回复中如实说明哪些部分尚未验证或失败原因。",
    });
    return { retry: true };
  }
  void recordServerGuardEvent(deps.db, user.id, {
    tool: "memento_ask",
    sessionId: opts.conversationId,
    outcome: evalRes.outcome,
    blocked: evalRes.blocked,
    followup: opts.guardRetried,
    deploy: evalRes.deploy,
    claim: evalRes.claim,
    check: evalRes.check,
    cwd: opts.project,
  });
  return { retry: false };
}

export async function* streamFallbackSynthesis(
  deps: Deps,
  user: UserRow,
  messages: Record<string, unknown>[],
  opts: { model?: string | null; signal?: AbortSignal; thinkingParts: string[] },
): AsyncGenerator<AgentLoopEvent, string, void> {
  messages.push({ role: "user", content: "请基于以上已收集的所有信息，直接给出最终总结与结论。" });
  let buf = "";
  for await (const chunk of streamChatCompletion(deps.settings, deps.redis(), compactLoopMessages(messages), {
    temperature: 0.3,
    maxTokens: 2500,
    user,
    model: opts.model,
    signal: opts.signal,
  })) {
    if (chunk.type === "thinking") {
      opts.thinkingParts.push(chunk.text);
      yield { type: "thinking", text: chunk.text };
    } else {
      buf += chunk.text;
      yield { type: "delta", text: chunk.text };
    }
  }
  return cleanGuardrailOutput(buf);
}
