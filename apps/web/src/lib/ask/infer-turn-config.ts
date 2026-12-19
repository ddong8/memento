import type { ExecutionMode, LooseToolCall, Turn } from "./turns";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

/** What a conversation's own turns say it ran with: agent, device, folder, project, session, model, effort. */
export interface InferredTurnConfig {
  executionMode?: ExecutionMode;
  deviceId?: string;
  cwd?: string;
  projectId?: string;
  sessionId?: string;
  model?: string;
  effort?: string;
}

/**
 * Reads the conversation's configuration back from its tool calls, newest first: the first value found for
 * each field wins. Used when a conversation has no saved config (older ones) or its device was "auto".
 */
export function inferConfigFromTurns(turnsList: Turn[]): InferredTurnConfig {
  const res: InferredTurnConfig = {};

  for (let i = turnsList.length - 1; i >= 0; i--) {
    const turn = turnsList[i];
    const calls: LooseToolCall[] = turn.toolCalls || turn.tool_calls || [];
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j];
      if (!call) continue;

      let args: Record<string, unknown> = {};
      if (typeof call.args === "object" && call.args !== null) {
        args = call.args;
      } else if (typeof call.args === "string") {
        try { args = JSON.parse(call.args); } catch (err) { logWebDiagIfUnexpected("infer-turn-config:inferConfigFromTurns", err, undefined, { ignoreSyntaxError: true }); }
      }

      let resObj: Record<string, unknown> = {};
      if (typeof call.result === "object" && call.result !== null) {
        resObj = call.result as Record<string, unknown>;
      } else if (typeof call.result === "string") {
        try { resObj = JSON.parse(call.result); } catch (err) { logWebDiagIfUnexpected("infer-turn-config:inferConfigFromTurns:L39", err, undefined, { ignoreSyntaxError: true }); }
      }

      const callObj: NonNullable<LooseToolCall["call"]> = call.call && typeof call.call === "object" ? call.call : {};

      const binary = (
        (args.binary as string) ||
        call.binary ||
        (callObj.binary as string) ||
        (resObj.binary as string) ||
        ""
      ).toLowerCase().trim();

      const action = (
        (resObj.action as string) ||
        (args.action as string) ||
        (call.name === "run_on_device" ? "shell" : call.name) ||
        ""
      ).toLowerCase().trim();

      const name = (call.name || callObj.name || "").toLowerCase().trim();
      const cmd = (
        (args.command as string) ||
        (args.prompt as string) ||
        (callObj.command as string) ||
        call.command ||
        ""
      ).toLowerCase().trim();

      let detectedMode: ExecutionMode | undefined;
      if (binary.includes("claude") || name === "claude" || cmd.includes("[claude")) {
        detectedMode = "claude";
      } else if (binary.includes("codex") || name === "codex" || cmd.includes("[codex")) {
        detectedMode = "codex";
      } else if (binary.includes("agy") || binary.includes("antigravity") || name === "antigravity" || cmd.includes("[antigravity") || cmd.includes("[agy")) {
        detectedMode = "antigravity";
      } else if (binary.includes("workbuddy") || binary.includes("codebuddy") || name === "workbuddy" || cmd.includes("[workbuddy")) {
        detectedMode = "workbuddy";
      } else if (binary === "cursor" || binary.includes("cursor-agent") || name === "cursor" || cmd.includes("[cursor")) {
        detectedMode = "cursor";
      } else if (binary === "gemini" || binary.includes("gemini-cli") || name === "gemini" || cmd.includes("[gemini")) {
        detectedMode = "gemini";
      } else if (binary === "opencode" || binary.includes("opencode") || name === "opencode" || cmd.includes("[opencode")) {
        detectedMode = "opencode";
      } else if (binary === "kiro" || binary.includes("kiro") || name === "kiro" || cmd.includes("[kiro")) {
        detectedMode = "kiro";
      } else if (binary === "copilot" || binary.includes("copilot") || name === "copilot" || cmd.includes("[copilot")) {
        detectedMode = "copilot";
      } else if (action === "shell" || ["bash", "sh", "zsh"].includes(binary) || cmd.includes("[shell")) {
        detectedMode = "shell";
      }

      if (detectedMode && !res.executionMode) {
        res.executionMode = detectedMode;
      }

      const pid = (args.project_id as string) || (callObj.project_id as string) || (resObj.project_id as string);
      if (pid && !res.projectId) {
        res.projectId = String(pid);
      }

      const sid = (resObj.session_id as string) || (args.session_id as string) || (callObj.session_id as string);
      if (sid && !res.sessionId) {
        res.sessionId = String(sid);
      }

      const mod = (args.model as string) || (callObj.model as string);
      if (mod && !res.model) {
        res.model = String(mod);
      }

      const eff = (args.effort as string) || (callObj.effort as string);
      if (eff && !res.effort) {
        res.effort = String(eff);
      }

      const tcCwd = (args.cwd as string) || (callObj.cwd as string);
      if (tcCwd && !res.cwd) {
        res.cwd = String(tcCwd);
      }

      const devCandidates = [
        resObj.device_id as string,
        resObj.device_name as string,
        call.device_name,
        args.device_id as string,
        callObj.device_name as string,
      ];
      for (const cand of devCandidates) {
        const trimmed = typeof cand === "string" ? cand.trim() : "";
        if (trimmed && !["auto", "ask_only", "all"].includes(trimmed.toLowerCase())) {
          if (!res.deviceId) {
            res.deviceId = trimmed;
          }
          break;
        }
      }

      if (res.executionMode && res.sessionId && res.projectId && res.deviceId) {
        return res;
      }
    }
  }
  return res;
}
