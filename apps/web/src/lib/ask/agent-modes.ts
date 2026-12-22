// Agents memento runs on a device. The four with their own integrations, the 5 built-in Agent Client Protocol
// agents, plus any custom ACP agents registered in `~/.memento/collector.json` (`custom_acp_agents`).
import type { ExecutionMode } from "./turns";

export const ACP_MODES = [
  { id: "opencode", label: "OpenCode", color: "var(--aurora-warn)" },
  { id: "gemini", label: "Gemini CLI", color: "#4285F4" },
  { id: "cursor", label: "Cursor", color: "var(--aurora-accent)" },
  { id: "kiro", label: "Kiro", color: "#9B5DE5" },
  { id: "copilot", label: "Copilot CLI", color: "var(--aurora-success)" },
] as const satisfies readonly { id: ExecutionMode; label: string; color: string }[];

export type AcpMode = (typeof ACP_MODES)[number]["id"];

export interface AcpModeItem {
  id: ExecutionMode;
  label: string;
  color: string;
  custom?: boolean;
}

const NON_CLI_MODES = new Set<string>(["", "ai", "agent", "rag", "shell"]);
const CORE_CLI_MODES = new Set<string>(["claude", "codex", "antigravity", "workbuddy"]);
const BUILTIN_CLI_MODES = new Set<string>([...CORE_CLI_MODES, ...ACP_MODES.map((m) => m.id)]);
const discoveredCustomAcpModes = new Set<string>();

/** A coding agent run on a device (has a session, a project folder, a worktree...), not AI 编排 or a shell. */
export function isCliAgentMode(mode: string, customInstalled?: readonly string[]): boolean {
  const m = (mode || "").trim().toLowerCase();
  if (!m || NON_CLI_MODES.has(m)) return false;
  if (BUILTIN_CLI_MODES.has(m) || discoveredCustomAcpModes.has(m)) return true;
  if (customInstalled?.some((x) => x.trim().toLowerCase() === m)) return true;
  return false;
}

export function isAcpMode(mode: string, customInstalled?: readonly string[]): boolean {
  const m = (mode || "").trim().toLowerCase();
  if (!m || NON_CLI_MODES.has(m) || CORE_CLI_MODES.has(m)) return false;
  if (ACP_MODES.some((a) => a.id === m) || discoveredCustomAcpModes.has(m)) return true;
  if (customInstalled?.some((x) => x.trim().toLowerCase() === m)) return true;
  return false;
}

/** Built-in + device-reported custom ACP agents, plus the current mode so a restored one always shows. */
export function acpModesFor(installed: readonly string[] | undefined, current: string): AcpModeItem[] {
  const have = new Set((installed ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean));
  const builtinIds = new Set<string>(ACP_MODES.map((m) => m.id));
  const out: AcpModeItem[] = [];

  for (const m of ACP_MODES) {
    if (have.has(m.id) || m.id === current) out.push(m);
  }

  // Dynamically include custom ACP agents configured in `~/.memento/collector.json` (`custom_acp_agents`)
  const curNorm = (current || "").trim().toLowerCase();
  const extraIds = new Set<string>([...have, ...(discoveredCustomAcpModes.has(curNorm) ? [curNorm] : [])]);
  for (const id of extraIds) {
    if (builtinIds.has(id) || CORE_CLI_MODES.has(id) || NON_CLI_MODES.has(id)) continue;
    discoveredCustomAcpModes.add(id);
    out.push({
      id: id as ExecutionMode,
      label: id
        .split(/[-_]+/)
        .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1) : ""))
        .join(" "),
      color: "var(--aurora-accent)",
      custom: true,
    });
  }
  return out;
}
