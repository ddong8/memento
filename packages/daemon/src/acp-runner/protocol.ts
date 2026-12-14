// The parts of memento's generic ACP runner that don't touch processes: which agents speak the Agent Client
// Protocol and how to start them, how a permission request is answered under each permission mode, and how
// session/update notifications become memento's agent events.
// Start commands are from each vendor's docs (checked 2026-11-26): OpenCode https://opencode.ai/docs/acp/ ,
// Cursor https://cursor.com/docs/cli/acp , Kiro https://kiro.dev/docs/cli/acp/ , Copilot CLI (GitHub changelog
// 2026-01-28), Gemini CLI `gemini --help` ("--experimental-acp  Starts the agent in ACP mode").

export type Json = Record<string, unknown>;
export type PermissionMode = "full" | "auto_edits" | "supervised" | "auto";

export interface AcpAgent {
  /** memento's execution mode / binary id */
  id: string;
  label: string;
  /** Executables to look for, in order */
  bins: string[];
  args: string[];
}

export const ACP_AGENTS: readonly AcpAgent[] = [
  { id: "opencode", label: "OpenCode", bins: ["opencode"], args: ["acp"] },
  { id: "gemini", label: "Gemini CLI", bins: ["gemini"], args: ["--experimental-acp"] },
  { id: "cursor", label: "Cursor", bins: ["cursor-agent", "agent"], args: ["acp"] },
  { id: "kiro", label: "Kiro", bins: ["kiro-cli"], args: ["acp"] },
  { id: "copilot", label: "Copilot CLI", bins: ["copilot"], args: ["--acp"] },
];

const RESERVED_AGENT_IDS = new Set(["ai", "agent", "rag", "claude", "claude_code", "codex", "antigravity", "agy", "workbuddy", "shell"]);
const SAFE_ACP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Validates and normalizes user-defined ACP agents from `~/.memento/collector.json` (`custom_acp_agents`). */
export function normalizeCustomAcpAgents(raw: unknown): AcpAgent[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpAgent[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!id || !SAFE_ACP_ID_RE.test(id) || RESERVED_AGENT_IDS.has(id) || seen.has(id)) continue;
    const rawBins = Array.isArray(rec.bins)
      ? rec.bins
      : typeof rec.bin === "string"
        ? [rec.bin]
        : typeof rec.command === "string"
          ? [rec.command]
          : [];
    const bins = rawBins.filter((b): b is string => typeof b === "string" && b.trim().length > 0).map((b) => b.trim());
    if (!bins.length) continue;
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === "string").map((a) => a.trim()).filter(Boolean)
      : ["acp"];
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 48) : id;
    seen.add(id);
    out.push({ id, label, bins, args });
  }
  return out;
}

/** Merges built-in ACP agents with user-configured custom ACP agents (custom entries may override built-in args). */
export function allAcpAgents(custom?: readonly AcpAgent[]): AcpAgent[] {
  if (!custom?.length) return [...ACP_AGENTS];
  const map = new Map<string, AcpAgent>();
  for (const a of ACP_AGENTS) map.set(a.id, a);
  for (const c of custom) map.set(c.id, c);
  return [...map.values()];
}

export function acpAgent(id: string, custom?: readonly AcpAgent[]): AcpAgent | undefined {
  const k = id.trim().toLowerCase();
  return allAcpAgents(custom).find((a) => a.id === k);
}

export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/** Tool kinds that only look (never change anything): allowed in every mode but "every step asks". */
const READ_ONLY_KINDS = new Set(["read", "search", "think", "fetch"]);
const EDIT_KINDS = new Set(["edit", "delete", "move"]);

/**
 * The option to pick on its own for a session/request_permission, or null when the user must decide.
 * Full access allows everything (preferring "allow once": memento keeps no standing grants for the agent);
 * auto-accept edits also allows file changes; "auto" allows what only reads; supervised asks for all.
 */
export function autoPermissionOption(options: PermissionOption[], toolKind: string, mode: PermissionMode): string | null {
  const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
  if (!allow) return null;
  const kind = toolKind.toLowerCase();
  if (mode === "full") return allow.optionId;
  if (mode === "supervised") return null;
  if (READ_ONLY_KINDS.has(kind)) return allow.optionId;
  if (mode === "auto_edits" && EDIT_KINDS.has(kind)) return allow.optionId;
  return null;
}

/** The option matching what the user chose on the approval card ("允许" / "本次都允许 …" / anything else = no). */
export function chosenPermissionOption(options: PermissionOption[], answer: string): { optionId: string; allowAll: boolean } | null {
  const a = answer.trim();
  const allowAll = a.startsWith("本次都允许");
  if (a === "允许" || allowAll) {
    const o = allowAll
      ? options.find((x) => x.kind === "allow_always") ?? options.find((x) => x.kind === "allow_once")
      : options.find((x) => x.kind === "allow_once") ?? options.find((x) => x.kind === "allow_always");
    return o ? { optionId: o.optionId, allowAll } : null;
  }
  const no = options.find((x) => x.kind === "reject_once") ?? options.find((x) => x.kind === "reject_always");
  return no ? { optionId: no.optionId, allowAll: false } : null;
}

/** One line for a tool call: its title, else what it touches. */
export function toolDetail(tc: Json): string {
  const title = str(tc.title);
  const loc = Array.isArray(tc.locations) && isObj(tc.locations[0]) ? str(tc.locations[0].path) : "";
  const raw = isObj(tc.rawInput) ? tc.rawInput : {};
  const cmd = str(raw.command) || (Array.isArray(raw.command) ? raw.command.join(" ") : "");
  return clip(title || cmd || loc || str(tc.kind) || "tool", 300);
}

/** Text of a tool call's content blocks (its output), for the timeline. */
export function toolOutput(tc: Json): string {
  if (!Array.isArray(tc.content)) return "";
  const parts: string[] = [];
  for (const c of tc.content) {
    if (!isObj(c)) continue;
    if (c.type === "content" && isObj(c.content) && typeof c.content.text === "string") parts.push(c.content.text);
    else if (c.type === "diff") parts.push(`改动 ${str(c.path)}`);
  }
  return clip(parts.join("\n").trim(), 4000);
}

export interface UpdateState {
  /** Tool calls seen, with the name they were opened under */
  tools: Map<string, string>;
}

/** A session/update notification as memento agent events (none for kinds memento doesn't show). */
export function updateToEvents(update: Json, state: UpdateState): Json[] {
  const kind = str(update.sessionUpdate);
  switch (kind) {
    case "agent_message_chunk": {
      const text = isObj(update.content) ? str(update.content.text) : "";
      return text ? [{ kind: "text_delta", text }] : [];
    }
    case "agent_thought_chunk": {
      const text = isObj(update.content) ? str(update.content.text) : "";
      return text ? [{ kind: "thinking", text }] : [];
    }
    case "tool_call": {
      const id = str(update.toolCallId);
      if (!id) return [];
      const name = str(update.kind) || "tool";
      state.tools.set(id, name);
      const status = str(update.status);
      const done = status === "completed" || status === "failed";
      return [{
        kind: "tool",
        id,
        name,
        detail: toolDetail(update),
        status: status === "failed" ? "failed" : done ? "done" : "running",
        ...(done && toolOutput(update) ? { output: toolOutput(update) } : {}),
      }];
    }
    case "tool_call_update": {
      const id = str(update.toolCallId);
      if (!id) return [];
      const status = str(update.status);
      if (status !== "completed" && status !== "failed") {
        return update.title ? [{ kind: "tool", id, detail: toolDetail(update), status: "running" }] : [];
      }
      const out = toolOutput(update);
      return [{ kind: "tool", id, status: status === "failed" ? "failed" : "done", ...(out ? { output: out } : {}) }];
    }
    case "plan": {
      const entries = Array.isArray(update.entries) ? update.entries.filter(isObj) : [];
      if (!entries.length) return [];
      const lines = entries.map((e) => `${str(e.status) === "completed" ? "☑" : "☐"} ${str(e.content)}`);
      return [{ kind: "thinking", text: `计划：\n${lines.join("\n")}\n` }];
    }
    default:
      return [];
  }
}

export interface AcpDiscoveredModel {
  id: string;
  name: string;
  desc: string;
}

/** Extracts advertised models and current model ID from an ACP `session/new` / `session/load` / `session/resume` response. */
export function extractAcpModels(sessionRes: Json): { availableModels: AcpDiscoveredModel[]; currentModelId: string } {
  const availableModels: AcpDiscoveredModel[] = [];
  const seen = new Set<string>();
  const add = (idRaw: unknown, nameRaw: unknown, descRaw?: unknown) => {
    const id = str(idRaw).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name = str(nameRaw).trim() || id;
    const desc = str(descRaw).trim();
    availableModels.push({ id, name, desc });
  };

  const modelsObj = isObj(sessionRes.models) ? sessionRes.models : {};
  let currentModelId = str(modelsObj.currentModelId).trim();
  if (Array.isArray(modelsObj.availableModels)) {
    for (const item of modelsObj.availableModels) {
      if (!isObj(item)) continue;
      add(item.modelId ?? item.id, item.name ?? item.label, item.description ?? item.desc);
    }
  }

  const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions.filter(isObj) : [];
  const modelOpt = configOptions.find((c) => str(c.id) === "model");
  if (modelOpt) {
    if (!currentModelId) currentModelId = str(modelOpt.currentValue).trim();
    if (Array.isArray(modelOpt.options)) {
      for (const item of modelOpt.options) {
        if (!isObj(item)) continue;
        add(item.value ?? item.id, item.name ?? item.label, item.description);
      }
    }
  }

  return { availableModels, currentModelId };
}

/** Matches a requested model name/id against the agent's advertised ACP model list (falls back to raw requested ID). */
export function resolveAcpRequestedModel(requested: string, available: readonly { id: string; name: string }[]): string {
  const req = requested.trim();
  if (!req) return "";
  const exact = available.find((m) => m.id === req);
  if (exact) return exact.id;
  const low = req.toLowerCase();
  const ci = available.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low);
  return ci ? ci.id : req;
}

/** Quotes a single argument for Windows `cmd.exe` when spawning a `.cmd`/`.bat` shim via `shell: true`. */
export function quoteWindowsCmdArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Builds spawn parameters for an ACP agent executable:
 * - On Windows `.cmd`/`.bat` shims: `shell: true` with a single quoted command line (avoids DEP0190 & broken spaces).
 * - On Windows `.exe` binaries and all POSIX platforms: `shell: false` with direct argv array.
 */
export function buildAcpSpawnSpec(
  cmd: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: boolean } {
  const viaShell = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  if (viaShell) {
    const quotedCmd = `"${cmd.replace(/"/g, '\\"')}"`;
    const quotedArgs = args.map(quoteWindowsCmdArg);
    return {
      command: quotedArgs.length ? `${quotedCmd} ${quotedArgs.join(" ")}` : quotedCmd,
      args: [],
      shell: true,
    };
  }
  return { command: cmd, args: [...args], shell: false };
}
