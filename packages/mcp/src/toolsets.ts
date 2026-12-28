import { z } from "zod";

/** Logical MCP tool groups that can be enabled/disabled via MEMENTO_MCP_TOOLSETS / MEMENTO_MCP_DISABLE_TOOLSETS. */
export const ALL_TOOLSETS = ["memory", "resonance", "todos", "devices", "tasks", "plans"] as const;
export type ToolsetName = (typeof ALL_TOOLSETS)[number];

/** Complete mapping from each logical toolset to its registered MCP tool names (29 tools total). */
export const TOOL_GROUPS: Record<ToolsetName, readonly string[]> = {
  memory: [
    "memory_search",
    "memory_recall",
    "memory_context",
    "memory_blueprint",
    "memory_store",
    "memory_archive_chat",
    "daily_summary",
    "memory_open",
    "memory_conversation",
    "memory_graph",
    "memory_core",
    "memory_project_map",
  ],
  resonance: ["mind_resonance", "memory_check_rule", "memory_pitfall", "memory_skill"],
  todos: ["todo_list", "todo_add", "todo_update"],
  devices: ["device_list", "device_logs"],
  tasks: ["task_start", "task_status", "task_wait_all", "task_list", "task_reply", "task_stop"],
  plans: ["plan_create", "plan_status"],
};

const TOOLSET_ALIASES: Record<string, readonly ToolsetName[]> = {
  memory: ["memory"],
  resonance: ["resonance"],
  learning: ["resonance"],
  todos: ["todos"],
  todo: ["todos"],
  devices: ["devices"],
  device: ["devices"],
  tasks: ["tasks"],
  task: ["tasks"],
  plans: ["plans"],
  plan: ["plans"],
  orchestration: ["devices", "tasks", "plans"],
  agents: ["devices", "tasks", "plans"],
};

function parseToolsetTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

export interface ResolveToolsetsOptions {
  /** Explicit toolset whitelist (overrides MEMENTO_MCP_TOOLSETS when provided). */
  toolsets?: readonly ToolsetName[];
  /** Explicit toolset blacklist (overrides MEMENTO_MCP_DISABLE_TOOLSETS when provided). */
  disableToolsets?: readonly ToolsetName[];
  /** Environment object to read MEMENTO_MCP_TOOLSETS / MEMENTO_MCP_DISABLE_TOOLSETS from. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the active toolset set from options or environment variables.
 * Defaults to all toolsets enabled when neither MEMENTO_MCP_TOOLSETS nor options.toolsets is specified.
 */
export function resolveEnabledToolsets(options?: ResolveToolsetsOptions): Set<ToolsetName> {
  const env = options?.env ?? process.env;
  let enabled: Set<ToolsetName>;

  if (options?.toolsets) {
    enabled = new Set<ToolsetName>(options.toolsets);
  } else {
    const tokens = parseToolsetTokens(env.MEMENTO_MCP_TOOLSETS);
    if (!tokens.length || tokens.includes("all") || tokens.includes("*")) {
      enabled = new Set<ToolsetName>(ALL_TOOLSETS);
    } else if (tokens.length === 1 && tokens[0] === "none") {
      enabled = new Set<ToolsetName>();
    } else {
      enabled = new Set<ToolsetName>();
      const unknown: string[] = [];
      for (const tok of tokens) {
        if (tok === "none") continue;
        const mapped = TOOLSET_ALIASES[tok];
        if (mapped) {
          for (const name of mapped) enabled.add(name);
        } else {
          unknown.push(tok);
        }
      }
      if (unknown.length) {
        console.error(
          `memento-mcp: ignoring unknown MEMENTO_MCP_TOOLSETS value(s): ${unknown.join(", ")} (valid: ${ALL_TOOLSETS.join(", ")}, all, none)`,
        );
      }
      if (!enabled.size) {
        console.error("memento-mcp: no valid toolsets matched MEMENTO_MCP_TOOLSETS; falling back to all toolsets.");
        enabled = new Set<ToolsetName>(ALL_TOOLSETS);
      }
    }
  }

  const disabledTokens = options?.disableToolsets
    ? [...options.disableToolsets]
    : parseToolsetTokens(env.MEMENTO_MCP_DISABLE_TOOLSETS);
  const unknownDisabled: string[] = [];
  for (const tok of disabledTokens) {
    if (tok === "all" || tok === "*") {
      enabled.clear();
      continue;
    }
    const mapped = TOOLSET_ALIASES[tok];
    if (mapped) {
      for (const name of mapped) enabled.delete(name);
    } else {
      unknownDisabled.push(tok);
    }
  }
  if (unknownDisabled.length) {
    console.error(
      `memento-mcp: ignoring unknown MEMENTO_MCP_DISABLE_TOOLSETS value(s): ${unknownDisabled.join(", ")} (valid: ${ALL_TOOLSETS.join(", ")})`,
    );
  }

  return enabled;
}

/** Builds concise server instructions scoped to the enabled toolsets. */
export function buildInstructions(enabled: ReadonlySet<ToolsetName>): string {
  const parts: string[] = ["Memento personal AI memory & multi-device orchestration."];
  if (enabled.has("memory")) {
    parts.push(
      'Start sessions by reading "0. 速览与章节索引" of CODE_BLUEPRINT.md (or memory_blueprint; project_name="me" for USER_BLUEPRINT.md).',
      "Desktop/web AI clients can call memory_archive_chat when the user asks to save or archive the current conversation into Memento.",
    );
  }
  if (enabled.has("resonance")) {
    parts.push(
      "Call mind_resonance for implicit intent & rules; call memory_check_rule before deploy/release/migration/data changes; record root-caused fixes with memory_pitfall.",
    );
  }
  if (enabled.has("todos")) {
    parts.push("Track follow-ups with todo_add / todo_list.");
  }
  if (enabled.has("tasks") || enabled.has("devices") || enabled.has("plans")) {
    parts.push(
      "For remote machines: device_list -> task_start -> task_status/task_wait_all (answer prompts via task_reply) or plan_create.",
    );
  }
  return parts.join(" ");
}

// ---- Reusable Zod validation schemas ----------------------------------------

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Strictly validates YYYY-MM-DD syntax AND real Gregorian calendar date (rejects 2026-02-30, 2026-13-01, etc.). */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const isoDateSchema = z
  .string()
  .regex(ISO_DATE_RE, "Date must be YYYY-MM-DD")
  .refine(isValidIsoDate, "Invalid calendar date");

export const isoDateOrEmptySchema = z.union([z.literal(""), isoDateSchema]);

export const nonEmptyString = (maxLen: number) => z.string().trim().min(1).max(maxLen);

/** Trimmed non-empty identifier (UUID, 8-char prefix, or slug id) rejecting control/newline characters. */
export const identifierSchema = (maxLen = 128) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maxLen)
    .refine((v) => !/[\r\n\0]/.test(v), "Identifier must not contain control characters");
