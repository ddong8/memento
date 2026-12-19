import { basename, join } from "node:path";

import { ACP_AGENTS, type AcpAgent } from "../acp-runner/protocol.js";
import { antigravityExecutable } from "../antigravity.js";
import { homeDir } from "../config.js";
import type { DiscoveredTool, DiscoveryEnv } from "../discovery.js";
import { findExecutable } from "../exec-env.js";
import { ensureWorkbuddyCliInstalled, workbuddyCliDir } from "../workbuddy.js";

/** Broad tool classification inside the Memento daemon. */
export type ToolCategory = "native_agent" | "acp_agent" | "knowledge";

/** How mid-turn steering / follow-up input is delivered to running tasks for a tool. */
export type ToolSteerMode = "stream_json" | "runner_stdio" | "none";

export interface ToolSessionRootsContext {
  home: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface ToolExecutableProbeContext {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Optional custom executable finder (for testing or custom PATH lookup). */
  findExecutable?: typeof findExecutable;
  /** Skip pre-probe installation hooks (e.g. during passive capability discovery). */
  skipPrepare?: boolean;
}

export interface ToolSessionFileMeta {
  /** Watched session/transcript file extensions (lowercase, with leading dot). */
  readonly extensions: readonly string[];
  /** Path segments used when deriving server-side relative paths (e.g. "/projects/", "/sessions/"). */
  readonly relativePathSegments?: readonly string[];
  /** Whether local project/workspace roots can be discovered from this tool's local store. */
  readonly supportsProjectDiscovery: boolean;
}

/**
 * Unified plugin adapter descriptor for an AI coding agent or local knowledge tool.
 *
 * Centralizes tool ID, alias normalization, executable probing, missing-binary guidance,
 * steering capability, and local session/project directory metadata so scheduling,
 * discovery, and execution modules can extend via `ToolAdapterRegistry` instead of
 * hardcoding tool-specific branches across multiple files.
 */
export interface ToolAdapter {
  /** Canonical tool ID (lowercase, e.g. "claude_code", "codex", "antigravity", "workbuddy", "opencode"). */
  readonly id: string;
  /** Human-readable display label (e.g. "Claude Code", "Codex", "Antigravity"). */
  readonly label: string;
  /** Tool category: built-in native agent, ACP protocol agent, or knowledge base tool. */
  readonly category: ToolCategory;
  /** Lowercase aliases that normalize to `id` (CLI names, legacy names, short names). */
  readonly aliases: readonly string[];
  /** Ordered executable candidates passed to `findExecutable` when `detectExecutable` is omitted. */
  readonly executableCandidates: readonly string[];
  /** Optional extra search directories appended during executable probing. */
  readonly extraBinDirs?: (ctx: ToolSessionRootsContext) => string[];
  /** Optional custom executable detector (e.g. Antigravity wrapper / official agy CLI). */
  readonly detectExecutable?: (ctx: ToolExecutableProbeContext) => Promise<string | undefined>;
  /** Optional pre-probe preparation hook (e.g. installing bundled WorkBuddy CLI wrapper). */
  readonly prepareExecutable?: () => Promise<void>;
  /** User-facing installation tip shown when the executable is not found on the device. */
  readonly missingExecutableHint: string;
  /** Whether system prompt hints can be passed via CLI flag instead of prepended to user prompt. */
  readonly supportsSystemPromptAppend?: boolean;
  /** Mid-turn steering mechanism supported by this tool. */
  readonly steerMode: ToolSteerMode;
  /** ACP protocol configuration when `category === "acp_agent"`. */
  readonly acp?: AcpAgent;
  /** Resolves local session/data root directories for watcher & project discovery. */
  readonly resolveSessionDirs: (ctx: ToolSessionRootsContext) => string[];
  /** Session file watcher / project discovery metadata. */
  readonly sessionFileMeta: ToolSessionFileMeta;
  /** Optional project discovery hook. */
  readonly discover?: (env?: DiscoveryEnv) => Promise<DiscoveredTool | null>;
}

export interface ToolExecutableProbeResult {
  adapter: ToolAdapter;
  executable: string | undefined;
}

const STRIP_EXE_EXT_RE = /\.(?:exe|cmd|bat|mjs|cjs|js|sh)$/i;

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function defaultAcpSessionDirs(agentId: string, ctx: ToolSessionRootsContext): string[] {
  const { home } = ctx;
  const platform = ctx.platform ?? process.platform;
  switch (agentId) {
    case "gemini":
      return [join(home, ".gemini", "tmp")];
    case "cursor":
      return [join(home, ".cursor", "projects")];
    case "copilot":
      return [join(home, ".copilot", "session-state")];
    case "opencode": {
      const xdgData = ctx.env?.XDG_DATA_HOME || join(home, ".local", "share");
      return [join(xdgData, "opencode")];
    }
    case "kiro": {
      if (platform === "darwin") return [join(home, "Library", "Application Support", "kiro-cli")];
      if (platform === "win32") return [join(ctx.env?.APPDATA || join(home, "AppData", "Roaming"), "kiro-cli")];
      return [join(ctx.env?.XDG_DATA_HOME || join(home, ".local", "share"), "kiro-cli")];
    }
    default:
      return [];
  }
}

const ACP_EXTRA_ALIASES: Readonly<Record<string, readonly string[]>> = {
  opencode: ["opencode", "opencode-cli"],
  gemini: ["gemini", "gemini-cli", "gemini_cli"],
  cursor: ["cursor", "cursor-agent"],
  kiro: ["kiro", "kiro-cli", "kiro_cli"],
  copilot: ["copilot", "copilot-cli", "github-copilot"],
};

const ACP_FILE_META: Readonly<Record<string, ToolSessionFileMeta>> = {
  gemini: { extensions: [".jsonl", ".json"], relativePathSegments: ["/.gemini/tmp/", "/tmp/"], supportsProjectDiscovery: true },
  cursor: { extensions: [".jsonl"], relativePathSegments: ["/projects/", "/agent-transcripts/"], supportsProjectDiscovery: true },
  copilot: { extensions: [".jsonl"], relativePathSegments: ["/session-state/"], supportsProjectDiscovery: true },
  opencode: { extensions: [".db", ".sqlite"], supportsProjectDiscovery: true },
  kiro: { extensions: [".db", ".sqlite"], supportsProjectDiscovery: true },
};

const GENERIC_BIN_NAMES = new Set(["agent", "cli", "ai", "bin", "run", "tool", "bot", "code"]);

/** Converts an `AcpAgent` descriptor (built-in or user-defined custom ACP agent) into a `ToolAdapter`. */
export function createAcpToolAdapter(agent: AcpAgent): ToolAdapter {
  const id = normalizeKey(agent.id);
  const specificBins = agent.bins.map(normalizeKey).filter((b) => b && !GENERIC_BIN_NAMES.has(b));
  const aliases = [...new Set([id, ...(ACP_EXTRA_ALIASES[id] ?? []), ...specificBins])];
  return {
    id,
    label: agent.label,
    category: "acp_agent",
    aliases,
    executableCandidates: [...agent.bins],
    missingExecutableHint: `\n💡 这台设备上没找到 ${agent.label}（${agent.bins.join(" / ")}），装好并登录后再试`,
    supportsSystemPromptAppend: false,
    steerMode: "runner_stdio",
    acp: { ...agent, id, bins: [...agent.bins], args: [...agent.args] },
    resolveSessionDirs: (ctx) => defaultAcpSessionDirs(id, ctx),
    sessionFileMeta: ACP_FILE_META[id] ?? { extensions: [".jsonl", ".json"], supportsProjectDiscovery: false },
  };
}

/**
 * Central plugin registry for daemon tool adapters.
 *
 * Supports canonical ID & alias normalization, executable probing, session-root queries,
 * and immutable overlays for per-user custom ACP agents.
 */
export class ToolAdapterRegistry {
  private readonly adapters = new Map<string, ToolAdapter>();
  private readonly aliasToId = new Map<string, string>();

  register(adapter: ToolAdapter, opts: { replace?: boolean } = {}): this {
    const id = normalizeKey(adapter.id);
    if (!id) throw new Error("ToolAdapter.id must be a non-empty string");

    const existing = this.adapters.get(id);
    if (existing && !opts.replace) {
      throw new Error(`ToolAdapter "${id}" is already registered`);
    }

    const normalizedAliases = [...new Set([id, ...adapter.aliases.map(normalizeKey).filter(Boolean)])];
    for (const alias of normalizedAliases) {
      const owner = this.aliasToId.get(alias);
      if (owner && owner !== id && !opts.replace) {
        throw new Error(`ToolAdapter alias "${alias}" is already bound to "${owner}"`);
      }
    }

    if (existing) {
      for (const [alias, owner] of this.aliasToId) {
        if (owner === id) this.aliasToId.delete(alias);
      }
    }

    const normalizedAdapter: ToolAdapter = {
      ...adapter,
      id,
      aliases: normalizedAliases,
      executableCandidates: [...adapter.executableCandidates],
    };
    this.adapters.set(id, normalizedAdapter);
    for (const alias of normalizedAliases) {
      this.aliasToId.set(alias, id);
    }
    return this;
  }

  unregister(idOrAlias: string): boolean {
    const id = this.normalizeId(idOrAlias);
    if (!id) return false;
    this.adapters.delete(id);
    for (const [alias, owner] of this.aliasToId) {
      if (owner === id) this.aliasToId.delete(alias);
    }
    return true;
  }

  /** Normalizes a tool ID or alias (case-insensitive) to its canonical adapter ID. */
  normalizeId(idOrAlias: string): string | undefined {
    const key = normalizeKey(idOrAlias);
    if (!key) return undefined;
    return this.aliasToId.get(key);
  }

  get(idOrAlias: string): ToolAdapter | undefined {
    const id = this.normalizeId(idOrAlias);
    return id ? this.adapters.get(id) : undefined;
  }

  has(idOrAlias: string): boolean {
    return this.normalizeId(idOrAlias) !== undefined;
  }

  /**
   * Resolves a CLI binary string (exact ID, alias, full path like `/usr/local/bin/claude`,
   * `.exe`/`.cmd`/`.mjs` wrapper, or legacy substring like `claude-code` / `codebuddy`)
   * to its registered `ToolAdapter`.
   */
  resolveByBinary(binary: string): ToolAdapter | undefined {
    const raw = normalizeKey(binary);
    if (!raw) return undefined;

    const exact = this.get(raw);
    if (exact) return exact;

    const base = basename(raw.replace(/\\/g, "/"));
    const stem = base.replace(STRIP_EXE_EXT_RE, "");
    const byStem = this.get(base) ?? this.get(stem);
    if (byStem) return byStem;

    // Substring match for legacy/compound native binary identifiers (e.g. "workbuddy_cli.mjs", "claude-fake-memento").
    // Scoped to native_agent adapters so arbitrary binaries like "plainagent-memento" never falsely match ACP agents.
    const sortedAliases = [...this.aliasToId.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [alias, id] of sortedAliases) {
      const candidate = this.adapters.get(id);
      if (!candidate || candidate.category !== "native_agent") continue;
      if (alias.length >= 3 && (stem.includes(alias) || raw.includes(alias))) {
        return candidate;
      }
    }
    return undefined;
  }

  list(filter?: { category?: ToolCategory }): ToolAdapter[] {
    const all = [...this.adapters.values()];
    if (!filter?.category) return all;
    return all.filter((a) => a.category === filter.category);
  }

  ids(filter?: { category?: ToolCategory }): string[] {
    return this.list(filter).map((a) => a.id);
  }

  /** Registers an ACP agent descriptor as a `ToolAdapter` in this registry. */
  registerAcpAgent(agent: AcpAgent, opts: { replace?: boolean } = {}): ToolAdapter {
    const adapter = createAcpToolAdapter(agent);
    this.register(adapter, opts);
    return adapter;
  }

  /** Creates a shallow clone of this registry (preserving all registered adapters). */
  clone(): ToolAdapterRegistry {
    const copy = new ToolAdapterRegistry();
    for (const adapter of this.adapters.values()) {
      copy.register(adapter, { replace: true });
    }
    return copy;
  }

  /** Returns a registry view overlaying user-configured custom ACP agents without mutating the base registry. */
  withCustomAcpAgents(customAgents?: readonly AcpAgent[]): ToolAdapterRegistry {
    if (!customAgents?.length) return this;
    const overlay = this.clone();
    for (const agent of customAgents) {
      overlay.registerAcpAgent(agent, { replace: true });
    }
    return overlay;
  }

  /** Probes whether the executable for a registered tool (or binary alias) exists on this device. */
  async probeExecutable(
    idOrBinary: string,
    ctx: ToolExecutableProbeContext = {},
  ): Promise<ToolExecutableProbeResult | null> {
    const adapter = this.resolveByBinary(idOrBinary);
    if (!adapter) return null;

    if (!ctx.skipPrepare && adapter.prepareExecutable) {
      await adapter.prepareExecutable();
    }

    if (adapter.detectExecutable) {
      const executable = await adapter.detectExecutable(ctx);
      return { adapter, executable };
    }

    if (!adapter.executableCandidates.length) {
      return { adapter, executable: undefined };
    }

    const home = ctx.home ?? homeDir(ctx.env);
    const extraDirs = adapter.extraBinDirs?.({ home, env: ctx.env, platform: ctx.platform });
    const finder = ctx.findExecutable ?? findExecutable;
    const executable = await finder([...adapter.executableCandidates], ctx.env, undefined, extraDirs);
    return { adapter, executable };
  }

  /** Resolves local session/data directories for a specific tool. */
  resolveSessionDirs(idOrAlias: string, ctx: Partial<ToolSessionRootsContext> = {}): string[] {
    const adapter = this.get(idOrAlias);
    if (!adapter) return [];
    return adapter.resolveSessionDirs({
      home: ctx.home ?? homeDir(ctx.env),
      env: ctx.env,
      platform: ctx.platform ?? process.platform,
    });
  }

  /** Resolves local session/data directories for every registered tool. */
  resolveAllSessionDirs(ctx: Partial<ToolSessionRootsContext> = {}): Map<string, string[]> {
    const resolvedCtx: ToolSessionRootsContext = {
      home: ctx.home ?? homeDir(ctx.env),
      env: ctx.env,
      platform: ctx.platform ?? process.platform,
    };
    const out = new Map<string, string[]>();
    for (const adapter of this.adapters.values()) {
      const dirs = adapter.resolveSessionDirs(resolvedCtx);
      if (dirs.length) out.set(adapter.id, dirs);
    }
    return out;
  }

  /** Returns the actionable install tip for a tool ID/binary, or empty string if unknown. */
  getMissingExecutableHint(idOrBinary: string): string {
    return this.resolveByBinary(idOrBinary)?.missingExecutableHint ?? "";
  }
}

/** Creates a fresh registry pre-populated with all built-in Memento tool adapters. */
export function createDefaultToolAdapterRegistry(): ToolAdapterRegistry {
  const registry = new ToolAdapterRegistry();

  registry.register({
    id: "claude_code",
    label: "Claude Code",
    category: "native_agent",
    aliases: ["claude_code", "claude", "claude-code"],
    executableCandidates: ["claude"],
    missingExecutableHint: "\n💡 请运行 npm install -g @anthropic-ai/claude-code 安装 Claude Code CLI",
    supportsSystemPromptAppend: true,
    steerMode: "stream_json",
    resolveSessionDirs: ({ home, env }) => {
      const root = env?.CLAUDE_CONFIG_DIR || join(home, ".claude");
      return [join(root, "projects"), join(root, "plans")];
    },
    sessionFileMeta: {
      extensions: [".jsonl", ".meta.json", ".md"],
      relativePathSegments: ["/projects/", "/plans/"],
      supportsProjectDiscovery: true,
    },
  });

  registry.register({
    id: "codex",
    label: "Codex",
    category: "native_agent",
    aliases: ["codex", "codex-cli", "openai-codex"],
    executableCandidates: ["codex"],
    missingExecutableHint: "\n💡 请运行 npm install -g @openai/codex 或参考 Codex 官方文档安装 Codex CLI",
    supportsSystemPromptAppend: false,
    steerMode: "runner_stdio",
    resolveSessionDirs: ({ home, env }) => {
      const root = env?.CODEX_HOME || join(home, ".codex");
      return [join(root, "sessions")];
    },
    sessionFileMeta: {
      extensions: [".jsonl", ".json"],
      relativePathSegments: ["/sessions/"],
      supportsProjectDiscovery: true,
    },
  });

  registry.register({
    id: "antigravity",
    label: "Antigravity",
    category: "native_agent",
    aliases: ["antigravity", "agy", "agy-cli", "antigravity-cli"],
    executableCandidates: ["agy"],
    detectExecutable: async () => antigravityExecutable(),
    missingExecutableHint:
      "\n💡 Antigravity 运行脚本没能写入 ~/.gemini/antigravity/bin（检查该目录的写权限和磁盘空间），并请保持 Antigravity 应用运行；处理后重启 Memento。",
    supportsSystemPromptAppend: false,
    steerMode: "runner_stdio",
    resolveSessionDirs: ({ home }) => [
      join(home, ".gemini", "antigravity", "brain"),
      join(home, ".gemini", "antigravity-cli", "brain"),
    ],
    sessionFileMeta: {
      extensions: [".jsonl"],
      relativePathSegments: ["/brain/"],
      supportsProjectDiscovery: true,
    },
  });

  registry.register({
    id: "workbuddy",
    label: "WorkBuddy",
    category: "native_agent",
    aliases: ["workbuddy", "codebuddy", "workbuddy-cli", "workbuddy_cli", "codebuddy-code"],
    executableCandidates: ["workbuddy_cli.mjs", "workbuddy.cmd", "workbuddy", "codebuddy"],
    prepareExecutable: async () => {
      await ensureWorkbuddyCliInstalled();
    },
    extraBinDirs: ({ home }) => [
      join(home, ".workbuddy", "bin"),
      join(home, "AppData", "Local", "workbuddy", "bin"),
      join(home, ".local", "bin"),
    ],
    missingExecutableHint:
      "\n💡 未检测到 CodeBuddy/WorkBuddy 命令行工具。请运行 npm install -g @tencent-ai/codebuddy-code 进行安装，并确保腾讯 WorkBuddy 客户端保持启动。",
    supportsSystemPromptAppend: true,
    steerMode: "runner_stdio",
    resolveSessionDirs: ({ home }) => [
      join(home, ".workbuddy", "projects"),
      join(home, ".codebuddy", "projects"),
      join(workbuddyCliDir(home), "projects"),
    ],
    sessionFileMeta: {
      extensions: [".jsonl"],
      relativePathSegments: ["/projects/", "/plans/"],
      supportsProjectDiscovery: true,
    },
  });

  for (const acp of ACP_AGENTS) {
    registry.registerAcpAgent(acp);
  }

  registry.register({
    id: "obsidian",
    label: "Obsidian",
    category: "knowledge",
    aliases: ["obsidian"],
    executableCandidates: [],
    missingExecutableHint: "",
    supportsSystemPromptAppend: false,
    steerMode: "none",
    resolveSessionDirs: () => [],
    sessionFileMeta: {
      extensions: [".md"],
      supportsProjectDiscovery: true,
    },
  });

  return registry;
}

/** Shared default registry of all built-in Memento tool adapters. */
export const defaultToolRegistry = createDefaultToolAdapterRegistry();
