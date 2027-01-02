// Alma (desktop AI client) conversations: reads `chat_threads.db` read-only and hands the watcher the same normalized
// JSONL as OpenCode / Kiro (acp-sync.ts).
//
// Alma can answer a turn itself (API providers) or pass it to a local CLI over ACP. Those CLIs write the same exchange
// to their own session store, which Memento already collects, so a turn answered by Codex, Claude Code or Antigravity
// is left to that collector. This is decided per turn, not per thread: the provider can be switched mid-thread.
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  columnSet,
  firstLineTitle,
  openReadOnlySqlite,
  parseJsonSafe,
  tableSet,
  toEpochMs,
  toIsoTimestamp,
  type ExtractedAcpSession,
  type SqliteDbLike,
} from "./acp-sync.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

/**
 * Alma rewrites a message without touching any timestamp (title, usage and final parts land just after the turn), so a
 * thread is read again for this long after its last update; the content hash decides whether anything goes up.
 */
export const ALMA_SETTLE_MS = 10 * 60_000;

const TOOL_INPUT_MAX = 2000;
const TOOL_OUTPUT_MAX = 4000;
const TOOL_NAME_MAX = 120;

/** APPDATA / XDG / ALMA_* describe the account this process runs as, not some other home directory. */
const envFor = (home: string): NodeJS.ProcessEnv => (home === homeDir() ? process.env : {});

export interface AlmaReadContext {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

export function almaDbCandidates(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = envFor(home),
): string[] {
  const dirs: string[] = [];
  const custom = env.ALMA_DATA_DIR?.trim();
  if (custom) dirs.push(custom);
  if (platform === "darwin") {
    dirs.push(join(home, "Library", "Application Support", "alma"));
  } else if (platform === "win32") {
    dirs.push(join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "alma"));
  } else {
    dirs.push(join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "alma"));
    dirs.push(join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "alma")); // Electron builds
  }
  return [...new Set(dirs)].map((d) => join(d, "chat_threads.db"));
}

export function findAlmaDb(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = envFor(home),
): string | null {
  return almaDbCandidates(home, platform, env).find((p) => existsSync(p)) ?? null;
}

// ── Which turns another collector already has ─────────────────────────────

type CliCollector = "antigravity" | "codex" | "claude_code";

/** ACP agents that keep their own transcript in a store Memento watches. Others are collected here. */
const ACP_COLLECTORS: Readonly<Record<string, CliCollector>> = {
  agy: "antigravity",
  "agy-acp": "antigravity",
  antigravity: "antigravity",
  codex: "codex",
  "codex-acp": "codex",
  claude: "claude_code",
  "claude-code": "claude_code",
  "claude-code-acp": "claude_code",
  "claude-agent-acp": "claude_code",
  "acp-extension-claude": "claude_code",
};

const PACKAGE_RUNNERS = new Set(["npx", "npm", "pnpm", "pnpx", "yarn", "bun", "bunx", "node", "cmd"]);
const RUNNER_SUBCOMMANDS = new Set(["exec", "dlx", "x", "run"]);

/** `C:\bin\codex-acp.cmd`, `@zed-industries/codex-acp@latest` -> `codex-acp`. */
function commandName(raw: string): string {
  const name = raw.trim().toLowerCase().split(/[\\/]/).pop() ?? "";
  return name.replace(/(?!^)@[^@]*$/, "").replace(/\.(?:exe|cmd|bat|ps1|mjs|cjs|js)$/, "");
}

/** The collector that has what this ACP command answers; only the program itself counts, never a later argument. */
export function acpCollector(command: unknown, args: unknown): CliCollector | null {
  const name = commandName(typeof command === "string" ? command : "");
  if (!PACKAGE_RUNNERS.has(name)) return ACP_COLLECTORS[name] ?? null;
  let list: unknown = args;
  if (typeof args === "string") {
    try {
      list = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim() || raw.startsWith("-") || /^\/[a-z]$/i.test(raw)) continue;
    const arg = commandName(raw);
    if (PACKAGE_RUNNERS.has(arg) || RUNNER_SUBCOMMANDS.has(arg)) continue;
    return ACP_COLLECTORS[arg] ?? null;
  }
  return null;
}

/** Whether that tool's sessions are on this computer for its collector to read. */
function collectorHasStore(tool: CliCollector, home: string, env: NodeJS.ProcessEnv): boolean {
  const dirs: Record<CliCollector, string[]> = {
    antigravity: [join(home, ".gemini", "antigravity-cli", "brain"), join(home, ".gemini", "antigravity", "brain")],
    codex: [join(env.CODEX_HOME?.trim() || join(home, ".codex"), "sessions")],
    claude_code: [join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "projects")],
  };
  return dirs[tool].some((d) => existsSync(d));
}

/** An ACP provider started with one of these writes its sessions somewhere its collector doesn't look. */
const RELOCATING_ENV = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"];

/** Ids of the providers whose turns another collector already has. */
function cliProviders(db: SqliteDbLike, tables: Set<string>, home: string, env: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  if (!tables.has("providers")) return out;
  const cols = columnSet(db, "providers");
  if (!cols.has("type") || !cols.has("acp_command")) return out;
  // Only the names of the variables matter here: their values (often keys) never leave SQLite.
  const relocated = cols.has("acp_env") ? RELOCATING_ENV.map((k) => `instr(COALESCE(acp_env, ''), '"${k}"') > 0`).join(" OR ") : "0";
  const rows = db
    .prepare(
      `SELECT id, acp_command, ${cols.has("acp_args") ? "acp_args" : "NULL AS acp_args"}, (${relocated}) AS relocated FROM providers WHERE type = 'acp'`,
    )
    .all();
  for (const r of rows) {
    const tool = acpCollector(r.acp_command, r.acp_args);
    if (tool && !r.relocated && collectorHasStore(tool, home, env)) out.add(String(r.id));
  }
  return out;
}

/** `providerId:modelId` -> `providerId`. */
const providerOf = (model: unknown): string => (typeof model === "string" ? model.split(":", 1)[0]! : "");

// ── Threads ───────────────────────────────────────────────────────────────

interface AlmaThread {
  id: string;
  title: string;
  provider: string;
  generating: boolean;
  updatedMs: number;
  cwd?: string;
  project?: string;
  /** Runs on another computer: a CLI's transcript, if any, is over there. */
  remote: boolean;
}

/** A folder Alma made for chats outside any project ("default", "temp-...") in its own data directory. */
function isAlmaFolder(path: string, dbPath: string): boolean {
  const norm = (p: string) => `${p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}/`;
  return norm(path).startsWith(norm(join(dirname(dbPath), "workspaces")));
}

interface AlmaListing {
  threads: AlmaThread[];
  cliProviders: Set<string>;
}

const col = (cols: Set<string>, name: string, fallback: string) => (cols.has(name) ? `t.${name}` : `${fallback} AS ${name}`);

/**
 * The threads with something to collect. Incognito threads never are, and threads every turn of which went to a CLI
 * with its own collector are left out before any message is read.
 */
function listThreads(
  db: SqliteDbLike,
  ctx: { dbPath: string; home: string; env: NodeJS.ProcessEnv },
  skip: (id: string, updatedMs: number, generating: boolean) => boolean = () => false,
): AlmaListing {
  const tables = tableSet(db);
  if (!tables.has("chat_threads") || !tables.has("chat_messages")) return { threads: [], cliProviders: new Set() };
  const cols = columnSet(db, "chat_threads");
  const wCols = tables.has("workspaces") && cols.has("workspace_id") ? columnSet(db, "workspaces") : new Set<string>();
  const w = (name: string) => (wCols.has(name) ? `w.${name}` : "NULL");
  const join1 = wCols.has("path") ? "LEFT JOIN workspaces w ON w.id = t.workspace_id" : "";
  // A worktree's thread belongs to the project the worktree was made from
  const join2 = join1 && wCols.has("parent_workspace_id") ? "LEFT JOIN workspaces p ON p.id = w.parent_workspace_id AND w.is_worktree = 1" : "";
  const rows = db
    .prepare(
      `SELECT t.id, t.updated_at, ${col(cols, "title", "''")}, ${col(cols, "model", "''")}, ${col(cols, "is_generating", "0")}, ` +
        `${join2 ? "COALESCE(p.path, w.path)" : w("path")} AS path, ${w("is_temporary")} AS is_temporary, ${w("is_session")} AS is_session, ` +
        `${w("remote_host_id")} AS remote_host_id FROM chat_threads t ${join1} ${join2} ` +
        `${cols.has("is_incognito") ? "WHERE COALESCE(t.is_incognito, 0) = 0" : ""} ORDER BY t.updated_at DESC`,
    )
    .all();
  const viaCli = cliProviders(db, tables, ctx.home, ctx.env);
  const usedStmt = hasUsage(db, tables) ? db.prepare("SELECT DISTINCT provider_id FROM usage_records WHERE thread_id = ?") : null;

  const threads: AlmaThread[] = [];
  for (const r of rows) {
    const id = String(r.id ?? "").trim();
    const updatedMs = toEpochMs(r.updated_at);
    const generating = Boolean(r.is_generating);
    if (!id || skip(id, updatedMs, generating)) continue;
    const provider = providerOf(r.model);
    const remote = Boolean(r.remote_host_id);
    if (!remote && viaCli.has(provider) && (usedStmt?.all(id) ?? []).every((u) => !u.provider_id || viaCli.has(String(u.provider_id)))) {
      continue;
    }
    const folder = typeof r.path === "string" ? r.path.trim() : "";
    const path = r.is_temporary || r.is_session || isAlmaFolder(folder, ctx.dbPath) ? "" : folder;
    threads.push({
      id,
      title: cleanTitle(r.title),
      provider,
      generating,
      updatedMs,
      remote,
      ...(path && !remote ? { cwd: path } : {}),
      ...(path ? { project: basename(path.replace(/\\/g, "/")) } : {}),
    });
  }
  return { threads, cliProviders: viaCli };
}

function hasUsage(db: SqliteDbLike, tables: Set<string>): boolean {
  if (!tables.has("usage_records")) return false;
  const cols = columnSet(db, "usage_records");
  return cols.has("thread_id") && cols.has("message_id") && cols.has("provider_id");
}

/** Alma names a thread "New Chat" until its first turn is over. */
function cleanTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  return /^(?:new (?:chat|thread|conversation)|untitled|新对话|新聊天)$/i.test(title) ? "" : title;
}

// ── Messages ──────────────────────────────────────────────────────────────

interface AlmaMessage {
  id: string;
  role: string;
  parts: Record<string, unknown>[];
  ts: string;
  /** Typed by a person, as opposed to a prompt Alma wrote (cron, agent reports, recovery...). */
  human: boolean;
}

/** Alma's own list of the user-role messages nobody typed, plus the briefs its agents hand each other. */
const AUTOMATED_SOURCES = new Set([
  "cron", "heartbeat", "system", "loop", "goal", "background-resume", "auto", "recovery",
  "dispatch", "routed", "lead-report", "thread-send", "team",
]);

/** The same kind of message from before Alma recorded a source. */
const AUTOMATED_TEXT = /^\[System(?: Event - CronJob "|: The app was restarted )/;

/** The messages on the branch of the conversation the user sees, oldest first. */
function readMessages(db: SqliteDbLike, threadId: string): AlmaMessage[] {
  const cols = columnSet(db, "chat_messages");
  const sub = cols.has("parent_tool_call_id") ? "AND parent_tool_call_id IS NULL" : "";
  const created = cols.has("created_at") ? "created_at" : "timestamp";
  const rows = db
    .prepare(
      `SELECT id, message, metadata, timestamp, ${created} AS created_at FROM chat_messages WHERE thread_id = ? ${sub} ORDER BY timestamp ASC, ${created} ASC, rowid ASC`,
    )
    .all(threadId);
  const thread = parseJsonSafe(db.prepare("SELECT metadata FROM chat_threads WHERE id = ?").get(threadId)?.metadata);
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const path = Array.isArray(thread?.activePath) ? [...new Set(thread.activePath.map(String))].filter((id) => byId.has(id)) : [];

  const out: AlmaMessage[] = [];
  for (const r of path.length ? path.map((id) => byId.get(id)!) : rows) {
    const msg = parseJsonSafe(r.message);
    const meta = parseJsonSafe(r.metadata) ?? {};
    const role = String(msg?.role ?? "").toLowerCase();
    if (!msg || (role !== "user" && role !== "assistant")) continue;
    // "Compacted N messages": the messages themselves are all still here
    if (meta.isCompactionIndicator || meta.isCompactionSummary || parseJsonSafe(msg.metadata)?.isCompactionSummary) continue;
    const parts = (Array.isArray(msg.parts) ? msg.parts : []).map(parseJsonSafe).filter((p) => p !== null);
    const automated = Boolean(meta.automated) || AUTOMATED_SOURCES.has(String(meta.source ?? ""));
    out.push({
      id: String(r.id),
      role,
      parts,
      ts: toIsoTimestamp(r.timestamp) || toIsoTimestamp(r.created_at),
      human: !automated && !AUTOMATED_TEXT.test(text(parts.find((p) => p.type === "text")?.text)),
    });
  }
  return out;
}

/** The messages of the turns no CLI collector has. */
function uncollected(db: SqliteDbLike, thread: AlmaThread, messages: AlmaMessage[], viaCli: Set<string>): AlmaMessage[] {
  if (thread.remote || !viaCli.size) return messages;
  const usedBy = new Map<string, string>();
  if (hasUsage(db, tableSet(db))) {
    for (const u of db.prepare("SELECT message_id, provider_id FROM usage_records WHERE thread_id = ?").all(thread.id)) {
      if (u.provider_id) usedBy.set(String(u.message_id), String(u.provider_id));
    }
  }
  const turns: { messages: AlmaMessage[]; providers: Set<string> }[] = [];
  for (const m of messages) {
    if (m.role === "user" || !turns.length) turns.push({ messages: [], providers: new Set() });
    const turn = turns[turns.length - 1]!;
    turn.messages.push(m);
    const provider = usedBy.get(m.id);
    if (provider) turn.providers.add(provider);
  }
  // A turn without a usage record (still running, stopped, steered into the next one) went where the following turn
  // went; the last one went to the thread's current model.
  let next = new Set([thread.provider]);
  const keep: AlmaMessage[][] = [];
  for (const turn of turns.reverse()) {
    if (turn.providers.size) next = turn.providers;
    if ([...next].some((p) => !viaCli.has(p))) keep.push(turn.messages);
  }
  return keep.reverse().flat();
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const asText = (v: unknown): string => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : JSON.stringify(v));

/** Whether a part of a message still being written can no longer change. */
function isSettled(part: Record<string, unknown>, last: boolean): boolean {
  const type = String(part.type ?? "");
  if (type === "text" || type === "reasoning") return part.state === "done" || (part.state === undefined && !last);
  if (type === "dynamic-tool" || type.startsWith("tool-")) return String(part.state ?? "").startsWith("output-");
  return true;
}

function assistantLines(m: AlmaMessage, running: boolean): string[] {
  const out: string[] = [];
  let at = Date.parse(m.ts) || 0;
  const push = (line: Record<string, unknown>) => out.push(JSON.stringify({ ...line, timestamp: at ? new Date(at).toISOString() : m.ts }));
  for (const [i, p] of m.parts.entries()) {
    // Everything written so far stays as it is, so a long answer goes up as it grows, each time only what's new
    if (running && !isSettled(p, i === m.parts.length - 1)) break;
    const type = String(p.type ?? "");
    at = Math.max(at, Number(p.reasoningStartedAt ?? p.executionStartedAt) || 0);
    if (type === "text") {
      if (text(p.text)) push({ type: "assistant", role: "assistant", content: text(p.text) });
    } else if (type === "reasoning") {
      if (text(p.text)) push({ type: "reasoning", role: "assistant", content: "[AI 思考过程]", thinking: text(p.text) });
    } else if (type === "dynamic-tool" || type.startsWith("tool-")) {
      const name = (text(p.toolName) || type.replace(/^tool-/, "") || "tool").split("\n", 1)[0]!.trim().slice(0, TOOL_NAME_MAX);
      const status = p.state === "output-available" ? "succeeded" : "failed";
      push({ type: "tool_call", role: "tool", tool_name: name, tool_input: asText(p.input).slice(0, TOOL_INPUT_MAX), status });
      at += Number(p.executionDurationMs) || 0;
      const output = (text(p.errorText) || asText(p.output)).slice(0, TOOL_OUTPUT_MAX);
      if (output) push({ type: "tool_result", role: "tool", tool_name: name, content: output, status });
    }
  }
  return out;
}

function userLine(m: AlmaMessage): string | null {
  const typed = m.parts.filter((p) => p.type === "text").map((p) => text(p.text)).filter(Boolean).join("\n");
  const files = m.parts.filter((p) => p.type === "file").map((p) => text(p.filename) || "文件");
  const content = typed || files.map((f) => `[附件: ${f}]`).join("\n");
  if (!content) return null;
  const role = m.human ? "user" : "system";
  return JSON.stringify({ type: role, role, content, timestamp: m.ts });
}

function buildSession(db: SqliteDbLike, thread: AlmaThread, viaCli: Set<string>): ExtractedAcpSession | null {
  const all = readMessages(db, thread.id);
  const running = thread.generating ? all[all.length - 1]?.id : undefined;
  const lines: string[] = [];
  let firstAsk = "";
  for (const m of uncollected(db, thread, all, viaCli)) {
    if (m.role === "user") {
      const line = userLine(m);
      if (!line) continue;
      if (!firstAsk && m.human) firstAsk = firstLineTitle((JSON.parse(line) as { content: string }).content) ?? "";
      lines.push(line);
    } else {
      lines.push(...assistantLines(m, m.id === running));
    }
  }
  if (!lines.length) return null;
  const title = thread.title || firstAsk;
  return {
    toolId: "alma",
    sessionId: thread.id,
    relativePath: `sessions/${thread.id}.jsonl`,
    content: lines.join("\n"),
    updatedMs: thread.updatedMs || Date.now(),
    ...(title ? { title } : {}),
    ...(thread.cwd ? { cwd: thread.cwd } : {}),
    ...(thread.project ? { project: thread.project } : {}),
  };
}

/** Runs `fn` on a connection of its own, closed right after: on Windows an open one gets in Alma's way. */
function withDb<T>(dbPath: string, what: string, fallback: T, fn: (db: SqliteDbLike) => T): T {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return fallback;
  try {
    return fn(db);
  } catch (err) {
    logDaemonDiagIfUnexpected(`alma-sync.${what}`, err, { dbPath });
    return fallback;
  } finally {
    db.close();
  }
}

const EMPTY: AlmaListing = { threads: [], cliProviders: new Set() };

/**
 * Alma's conversations that no other collector has, one at a time (the first sync may cover years of them).
 * `knownUpdatedMs` (`threadId -> updatedMs`) skips threads that haven't changed since and have settled.
 */
export function* readAlmaSessions(
  dbPath: string,
  knownUpdatedMs?: ReadonlyMap<string, number>,
  ctx: AlmaReadContext = {},
): Generator<ExtractedAcpSession> {
  const home = ctx.home ?? homeDir();
  const env = ctx.env ?? envFor(home);
  const now = ctx.now ?? Date.now();
  const listing = withDb(dbPath, "list", EMPTY, (db) =>
    listThreads(
      db,
      { dbPath, home, env },
      (id, updatedMs, generating) =>
        !generating && updatedMs > 0 && knownUpdatedMs?.get(id) === updatedMs && now - updatedMs > ALMA_SETTLE_MS,
    ),
  );
  for (const thread of listing.threads) {
    const session = withDb(dbPath, "read", null, (db) => buildSession(db, thread, listing.cliProviders));
    if (session) yield session;
  }
}

/** Titles of the threads collected from Alma (it names a thread, and the user renames it, after the turn went up). */
export function readAlmaTitles(home = homeDir(), ctx: Omit<AlmaReadContext, "home" | "now"> = {}): Map<string, string> {
  const env = ctx.env ?? envFor(home);
  const dbPath = findAlmaDb(home, ctx.platform, env);
  if (!dbPath) return new Map();
  const { threads } = withDb(dbPath, "titles", EMPTY, (db) => listThreads(db, { dbPath, home, env }));
  return new Map(threads.filter((t) => t.title).map((t) => [t.id, t.title]));
}

/** Project folders known to Alma on this computer; null when the store can't be read. */
export function readAlmaDirectories(dbPath: string): string[] | null {
  return withDb<string[] | null>(dbPath, "directories", null, (db) => {
    if (!tableSet(db).has("workspaces")) return [];
    const cols = columnSet(db, "workspaces");
    if (!cols.has("path")) return [];
    const own = ["is_temporary", "is_session", "is_worktree"].filter((c) => cols.has(c)).map((c) => `COALESCE(${c}, 0) = 0`);
    if (cols.has("remote_host_id")) own.push("remote_host_id IS NULL");
    const rows = db.prepare(`SELECT DISTINCT path FROM workspaces WHERE ${["path != ''", ...own].join(" AND ")} LIMIT 500`).all();
    return rows.map((r) => String(r.path).trim()).filter((p) => p && !isAlmaFolder(p, dbPath));
  });
}
