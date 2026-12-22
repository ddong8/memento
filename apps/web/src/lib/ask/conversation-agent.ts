import type { AskConversationSummary } from "@/lib/api-client";

import type { LooseToolCall, Turn } from "./turns";

export interface ConversationAgentInfo {
  id: "claude_code" | "antigravity" | "codex" | "workbuddy" | "cursor" | "gemini" | "opencode" | "kiro" | "copilot" | "shell" | "ai";
  name: string;
  brandId?: "claude_code" | "antigravity" | "codex" | "workbuddy" | "cursor";
}

export function sanitizeConversationTitle(raw?: string | null, fallback?: string): string {
  if (!raw) return fallback || "";
  let t = raw.trim();
  if (t.includes("\ufffd") || t.startsWith("\\n") || t.startsWith("\n") || /(?:\\[0-7]{3}){2,}/.test(t)) {
    return fallback || "";
  }
  t = t.replace(/^【前序会话核心记忆快照[\s\S]*?(?:当前用户指令|用户)[：:]\s*/i, "");
  t = t.replace(/^【前文对话历史】[\s\S]*?(?:【当前用户指令】|用户[：:])\s*/i, "");
  t = t.replace(/^【前文对话历史】\s*/i, "");
  t = t.replace(/^【前序会话核心记忆快照[\s\S]*?】\s*/i, "");
  t = t.replace(/^用户[：:]\s*/i, "").trim();
  const firstLine = t.split("\n")[0]?.trim();
  return firstLine || fallback || "";
}

export function resolveConversationAgent(c: AskConversationSummary): ConversationAgentInfo {
  const cfg = c.config || {};
  const rawMode = String(
    cfg.executionMode ||
    cfg.execution_mode ||
    cfg.mode ||
    cfg.agent ||
    cfg.tool ||
    c.execution_mode ||
    c.executionMode ||
    ""
  ).toLowerCase().trim();

  const model = String(cfg.model || cfg.selectedModel || c.model || "").toLowerCase();
  const title = (c.title || "").toLowerCase();

  // Tier 1: Explicit execution mode / agent tool takes highest priority
  // (e.g. Antigravity running a claude-* model must stay Antigravity, not Claude Code)
  if (rawMode.includes("antigravity") || rawMode.includes("agy")) {
    return { id: "antigravity", name: "Google Antigravity", brandId: "antigravity" };
  }
  if (rawMode.includes("claude")) {
    return { id: "claude_code", name: "Claude Code", brandId: "claude_code" };
  }
  if (rawMode.includes("codex") || rawMode.includes("openai")) {
    return { id: "codex", name: "OpenAI Codex", brandId: "codex" };
  }
  if (rawMode.includes("workbuddy") || rawMode.includes("codebuddy")) {
    return { id: "workbuddy", name: "WorkBuddy", brandId: "workbuddy" };
  }
  if (rawMode === "cursor" || rawMode === "cursor-agent") {
    return { id: "cursor", name: "Cursor", brandId: "cursor" };
  }
  if (rawMode === "gemini" || rawMode === "gemini-cli") {
    return { id: "gemini", name: "Gemini CLI" };
  }
  if (rawMode === "opencode") {
    return { id: "opencode", name: "OpenCode" };
  }
  if (rawMode === "kiro" || rawMode === "kiro-cli") {
    return { id: "kiro", name: "Kiro" };
  }
  if (rawMode === "copilot" || rawMode === "copilot-cli") {
    return { id: "copilot", name: "Copilot CLI" };
  }
  if (rawMode === "shell" || rawMode === "bash" || rawMode === "sh") {
    return { id: "shell", name: "终端 Shell" };
  }

  // Tier 2: Infer from model when execution mode is unset or "ai"
  if (model.includes("gemini") || model.includes("argon")) {
    return { id: "antigravity", name: "Google Antigravity", brandId: "antigravity" };
  }
  if (
    model.includes("claude") ||
    model.includes("sonnet") ||
    model.includes("opus") ||
    model.includes("haiku") ||
    model.includes("fable")
  ) {
    return { id: "claude_code", name: "Claude Code", brandId: "claude_code" };
  }
  if (
    model.includes("gpt") ||
    model.includes("o1") ||
    model.includes("o3") ||
    model.includes("o4") ||
    model.includes("codex")
  ) {
    return { id: "codex", name: "OpenAI Codex", brandId: "codex" };
  }

  // Tier 3: Infer from explicit bracket tags in title
  if (title.includes("[antigravity") || title.includes("[agy")) {
    return { id: "antigravity", name: "Google Antigravity", brandId: "antigravity" };
  }
  if (title.includes("[claude") || title.includes("claude-")) {
    return { id: "claude_code", name: "Claude Code", brandId: "claude_code" };
  }
  if (title.includes("[codex")) {
    return { id: "codex", name: "OpenAI Codex", brandId: "codex" };
  }
  if (title.includes("[workbuddy")) {
    return { id: "workbuddy", name: "WorkBuddy", brandId: "workbuddy" };
  }
  if (title.includes("[shell]")) {
    return { id: "shell", name: "终端 Shell" };
  }

  // Tier 4: Explicit AI orchestration mode (when no underlying CLI agent was inferred)
  if (rawMode === "ai") {
    return { id: "ai", name: "AI 编排" };
  }

  // Tier 5: Default fallback (system primary agent is Claude Code)
  return { id: "claude_code", name: "Claude Code", brandId: "claude_code" };
}

/** 跨平台安全解析时间戳，防御 iOS Safari / WebKit 空格时间与非规范 ISO 格式 */
export function safeParseConversationTime(val?: string | null): number {
  if (!val) return 0;
  let str = String(val).trim();
  if (!str) return 0;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(str)) {
    str = str.replace(" ", "T");
  }
  const d = new Date(str);
  const t = d.getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * The agent and model a conversation's own turns ran with, newest first: the latest turn that recorded its mode
 * decides ("ai" included: an AI answer's calls name the agent it dispatched, which is not the conversation's tool);
 * older turns without one are read from their device calls' binary.
 */
export function inferAgentFromTurns(turns: readonly Turn[]): { mode: string; model: string } {
  let turnInferredMode = "";
  let turnInferredModel = "";
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    const tMode = String(t?.execution_mode || t?.executionMode || "").toLowerCase().trim();
    if (!turnInferredModel && t?.model) {
      turnInferredModel = String(t.model);
    }
    // The latest answer that recorded its mode decides, "ai" included: an AI answer's calls name the agent
    // it dispatched (binary "claude"), which is not the conversation's tool
    if (!turnInferredMode && tMode) {
      turnInferredMode = tMode;
      break;
    }
    const tcs = t?.toolCalls || t?.tool_calls;
    if (!turnInferredMode && Array.isArray(tcs)) {
      for (let j = tcs.length - 1; j >= 0; j--) {
        const tc: LooseToolCall | undefined = tcs[j];
        const bin = String(
          tc?.args?.binary || tc?.binary || tc?.call?.binary || (tc?.result as { binary?: string } | undefined)?.binary || tc?.name || ""
        ).toLowerCase();
        if (bin.includes("agy") || bin.includes("antigravity")) {
          turnInferredMode = "antigravity";
          break;
        }
        if (bin.includes("workbuddy") || bin.includes("codebuddy")) {
          turnInferredMode = "workbuddy";
          break;
        }
        if (bin.includes("claude")) {
          turnInferredMode = "claude";
          break;
        }
        if (bin.includes("codex")) {
          turnInferredMode = "codex";
          break;
        }
        if (bin === "cursor" || bin.includes("cursor-agent")) {
          turnInferredMode = "cursor";
          break;
        }
        if (bin === "gemini" || bin.includes("gemini-cli")) {
          turnInferredMode = "gemini";
          break;
        }
        if (bin === "opencode" || bin.includes("opencode")) {
          turnInferredMode = "opencode";
          break;
        }
        if (bin === "kiro" || bin.includes("kiro")) {
          turnInferredMode = "kiro";
          break;
        }
        if (bin === "copilot" || bin.includes("copilot")) {
          turnInferredMode = "copilot";
          break;
        }
      }
    }
    if (turnInferredMode) break;
  }

  return { mode: turnInferredMode, model: turnInferredModel };
}

/**
 * The mode the conversation shows: the picked agent, unless it is AI 编排; then what its turns ran with, then the
 * saved config's.
 */
export function effectiveConversationMode(
  executionMode: string | undefined,
  turnMode: string,
  config: Record<string, unknown> | null | undefined,
): string {
  const savedMode = String(config?.execution_mode || config?.executionMode || "").toLowerCase().trim();
  if (executionMode && executionMode !== "ai") return executionMode;
  return (
    (turnMode && turnMode !== "ai" ? turnMode : "") ||
    (turnMode === "ai" ? "ai" : "") ||
    (savedMode && savedMode !== "ai" ? savedMode : executionMode || savedMode)
  );
}

/** The accent color of an agent's brand (chips, the composer's ring). */
export function agentBrandColor(agent: Pick<ConversationAgentInfo, "brandId" | "id">): string {
  switch (agent.brandId) {
    case "claude_code":
      return "#D97757";
    case "antigravity":
      return "#3186FF";
    case "codex":
      return "#10A37F";
    case "workbuddy":
      return "#0EC7A8";
    case "cursor":
      return "var(--aurora-accent)";
    default:
      if (agent.id === "gemini") return "#4285F4";
      if (agent.id === "opencode") return "var(--aurora-warn)";
      if (agent.id === "kiro") return "#9B5DE5";
      if (agent.id === "copilot") return "var(--aurora-success)";
      return agent.id === "shell" ? "#38BDF8" : "var(--aurora-accent)";
  }
}
