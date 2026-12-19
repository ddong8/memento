/**
 * Turns an agent CLI's JSONL stream into a few event kinds the server and the
 * task card understand:
 *
 *   {kind: session, session_id, model?}
 *   {kind: text, text}                              what the agent says along the way
 *   {kind: tool, id, name, detail, status, output?} status: running | done | failed
 *   {kind: usage, cost_usd?, input_tokens?, cache_read_tokens?, cache_write_tokens?, output_tokens?, duration_ms?, turns?}
 *   {kind: compact, trigger?, pre_tokens?}          Claude Code summarized the context so far
 *   {kind: error, message}
 *
 *   {kind: question, id, tool, header?, question, options, is_multi_select, status: waiting | answered, answer?}
 *
 * Claude Code: `claude -p --output-format stream-json --verbose --permission-prompt-tool stdio`.
 * Codex: `codex exec --json`, or assets/codex_app.mjs, which prints the same lines.
 * Google's Antigravity CLI: `agy -p --output-format stream-json` (AgyCliStreamParser).
 */
import { ClaudeStreamParser } from "./agent-stream/claude-parser.js";
import { CodexStreamParser } from "./agent-stream/codex-parser.js";
import { registerBinaryParserFactory } from "./agent-stream/common.js";
import { UniversalStreamParser } from "./agent-stream/universal-parser.js";

registerBinaryParserFactory((binary: string) => {
  const b = binary.toLowerCase();
  if (b.includes("claude")) return new ClaudeStreamParser();
  if (b.includes("codex")) return new CodexStreamParser();
  return new UniversalStreamParser();
});

export {
  AgentStreamParser,
  TOOL_OUTPUT_HEAD,
  TOOL_OUTPUT_TAIL,
  cleanSessionId,
  clipOutput,
  toolArgsDetail,
  type AgentEvent,
} from "./agent-stream/common.js";
export {
  APPROVAL_ALLOW,
  APPROVAL_ALLOW_ALL,
  APPROVAL_DENY,
  ClaudeStreamParser,
  claudeToolDetail,
  describeToolRequest,
} from "./agent-stream/claude-parser.js";
export { CodexStreamParser, codexCommand, codexErrorText } from "./agent-stream/codex-parser.js";
export { UniversalStreamParser } from "./agent-stream/universal-parser.js";
export { AgyCliStreamParser, agyToolDetail, agyToolOutput } from "./agent-stream/agy-parser.js";
export { AgentEventLog } from "./agent-stream/event-log.js";
