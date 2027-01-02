import { mkdirSync, mkdtempSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acpCollector, ALMA_SETTLE_MS, almaDbCandidates, findAlmaDb, readAlmaSessions, readAlmaTitles } from "../src/alma-sync.js";
import { discoverAlma } from "../src/discovery.js";
import type { IngestClient, IngestDocument } from "../src/ingest.js";
import { FileWatcher } from "../src/watcher.js";

const AT = Date.parse("2026-12-30T08:00:00.000Z");
const iso = (min: number) => new Date(AT + min * 60_000).toISOString();

let home: string;
let dbPath: string;
let db: DatabaseSync;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "memento-alma-"));
  dbPath = almaDbCandidates(home, process.platform, {})[0]!;
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT, is_generating INTEGER DEFAULT 0, metadata TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, is_incognito INTEGER DEFAULT 0, workspace_id TEXT, parent_thread_id TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_id TEXT, message TEXT NOT NULL, timestamp TEXT NOT NULL,
      metadata TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_tool_call_id TEXT);
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT, is_temporary INTEGER DEFAULT 0, is_session INTEGER DEFAULT 0,
      is_worktree INTEGER DEFAULT 0, parent_workspace_id TEXT, remote_host_id TEXT);
    CREATE TABLE providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, acp_command TEXT, acp_args TEXT, acp_env TEXT, api_key TEXT);
    CREATE TABLE usage_records (id INTEGER PRIMARY KEY, message_id TEXT, thread_id TEXT, model TEXT, provider_id TEXT);
  `);
  provider("api", "openai");
  provider("agy", "acp", "agy", ["--acp"]);
  provider("codex", "acp", "C:\\tools\\codex-acp.exe", []);
  provider("claude", "acp", "npx", ["-y", "@zed-industries/claude-code-acp@latest"]);
  provider("pi", "acp", "pi-acp", []);
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

function provider(id: string, type: string, command: string | null = null, args: string[] | null = null, env: Record<string, string> | null = null) {
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, 'never-read')").run(id, type, command, args && JSON.stringify(args), env && JSON.stringify(env));
}

function thread(id: string, model: string, extra: { title?: string; updated?: string; generating?: boolean; incognito?: boolean; workspace?: string; metadata?: unknown } = {}) {
  db.prepare("INSERT INTO chat_threads (id, title, model, is_generating, metadata, created_at, updated_at, is_incognito, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, extra.title ?? `标题 ${id}`, model, extra.generating ? 1 : 0, extra.metadata ? JSON.stringify(extra.metadata) : null,
    iso(0), extra.updated ?? iso(30), extra.incognito ? 1 : 0, extra.workspace ?? null,
  );
}

let clock = 0;
function message(threadId: string, id: string, role: string, parts: unknown[] | string, extra: { metadata?: unknown; provider?: string; toolCall?: string } = {}) {
  const at = iso(clock++ / 10);
  const body = { id, role, parts: typeof parts === "string" ? [{ type: "text", text: parts }] : parts };
  db.prepare("INSERT INTO chat_messages VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)").run(
    id, threadId, JSON.stringify(body), at, extra.metadata ? JSON.stringify(extra.metadata) : null, at, at, extra.toolCall ?? null,
  );
  if (extra.provider) {
    db.prepare("INSERT INTO usage_records (message_id, thread_id, model, provider_id) VALUES (?, ?, 'm', ?)").run(id, threadId, extra.provider);
  }
}

/** One question and its answer. */
function exchange(threadId: string, n: string, providerId?: string) {
  message(threadId, `${threadId}-${n}-q`, "user", `问${n}`);
  message(threadId, `${threadId}-${n}-a`, "assistant", `答${n}`, { provider: providerId });
}

const installCli = (...dirs: string[]) => dirs.forEach((d) => mkdirSync(join(home, d), { recursive: true }));
const AGY = join(".gemini", "antigravity-cli", "brain");
const CODEX = join(".codex", "sessions");
const CLAUDE = join(".claude", "projects");

const read = (known?: ReadonlyMap<string, number>, now?: number) => [...readAlmaSessions(dbPath, known, { home, env: {}, now })];
const lines = (content: string) => content.split("\n").map((l) => JSON.parse(l) as Record<string, string>);
const said = (id: string) => {
  const s = read().find((x) => x.sessionId === id);
  return s ? lines(s.content).map((l) => l.content) : null;
};

describe("Alma conversations", () => {
  it("finds the store on each platform, and the environment of this account only applies to its own home", () => {
    const norm = (ps: string[]) => ps.map((p) => p.replace(/\\/g, "/"));
    expect(norm(almaDbCandidates("/h", "darwin", {}))).toEqual(["/h/Library/Application Support/alma/chat_threads.db"]);
    expect(norm(almaDbCandidates("/h", "win32", {}))).toEqual(["/h/AppData/Roaming/alma/chat_threads.db"]);
    expect(norm(almaDbCandidates("/h", "win32", { APPDATA: "/roam" }))).toEqual(["/roam/alma/chat_threads.db"]);
    expect(norm(almaDbCandidates("/h", "linux", {}))).toEqual(["/h/.local/share/alma/chat_threads.db", "/h/.config/alma/chat_threads.db"]);
    expect(norm(almaDbCandidates("/h", "linux", { XDG_DATA_HOME: "/d", XDG_CONFIG_HOME: "/c", ALMA_DATA_DIR: "/mine" }))).toEqual([
      "/mine/chat_threads.db", "/d/alma/chat_threads.db", "/c/alma/chat_threads.db",
    ]);
    expect(findAlmaDb(home)).toBe(dbPath);
    expect(findAlmaDb(join(home, "someone-else"))).toBeNull();
  });

  it("normalizes text, thinking, tools and attachments of an API-model thread", () => {
    db.prepare("INSERT INTO workspaces (id, path) VALUES ('w', '/work/demo')").run();
    thread("t", "api:gpt", { workspace: "w" });
    message("t", "u1", "user", [{ type: "file", filename: "图.png", url: "data:image/png;base64,AAAA" }, { type: "text", text: "看看这个" }]);
    message("t", "a1", "assistant", [
      { type: "step-start" },
      { type: "reasoning", text: "先读文件", state: "done" },
      { type: "tool-Read", toolCallId: "c1", state: "output-available", input: { path: "a.ts" }, output: "内容" },
      { type: "dynamic-tool", toolName: "mcp__x__run", state: "output-error", input: {}, errorText: "超时" },
      { type: "text", text: "读完了", state: "done" },
    ], { provider: "api" });
    message("t", "u2", "user", [{ type: "file", filename: "b.pdf", url: "http://127.0.0.1/b" }]);

    const [s] = read();
    expect(s).toMatchObject({
      toolId: "alma", sessionId: "t", relativePath: "sessions/t.jsonl", title: "标题 t", cwd: "/work/demo", project: "demo", updatedMs: AT + 30 * 60_000,
    });
    expect(lines(s!.content).map(({ timestamp, ...l }) => (expect(Date.parse(timestamp!)).toBeGreaterThan(0), l))).toEqual([
      { type: "user", role: "user", content: "看看这个" },
      { type: "reasoning", role: "assistant", content: "[AI 思考过程]", thinking: "先读文件" },
      { type: "tool_call", role: "tool", tool_name: "Read", tool_input: '{"path":"a.ts"}', status: "succeeded" },
      { type: "tool_result", role: "tool", tool_name: "Read", content: "内容", status: "succeeded" },
      { type: "tool_call", role: "tool", tool_name: "mcp__x__run", tool_input: "{}", status: "failed" },
      { type: "tool_result", role: "tool", tool_name: "mcp__x__run", content: "超时", status: "failed" },
      { type: "assistant", role: "assistant", content: "读完了" },
      { type: "user", role: "user", content: "[附件: b.pdf]" },
    ]);
    expect(s!.content).not.toContain("base64");
  });

  it("follows the branch on screen, and leaves out sub-agent messages and compaction markers", () => {
    thread("t", "api:gpt", { metadata: { activePath: ["u1", "a2", "gone", "mark"] } });
    message("t", "u1", "user", "问");
    message("t", "a1", "assistant", "被重新生成掉的回答");
    message("t", "a2", "assistant", "现在的回答");
    message("t", "mark", "assistant", "Compacted 2 messages", { metadata: { isCompactionIndicator: true } });
    thread("flat", "api:gpt");
    message("flat", "f1", "user", "问");
    message("flat", "f2", "assistant", "子任务的话", { toolCall: "call-1" });
    message("flat", "f3", "assistant", "答");
    expect(said("t")).toEqual(["问", "现在的回答"]);
    expect(said("flat")).toEqual(["问", "答"]);
  });

  it("never collects an incognito thread, its title included", () => {
    thread("open", "api:gpt");
    exchange("open", "1", "api");
    thread("secret", "api:gpt", { incognito: true });
    exchange("secret", "1", "api");
    expect(read().map((s) => s.sessionId)).toEqual(["open"]);
    expect([...readAlmaTitles(home, { env: {} }).keys()]).toEqual(["open"]);
  });

  it("prompts Alma wrote itself are not the user's words", () => {
    thread("t", "api:gpt", { title: "New Chat" });
    message("t", "u1", "user", "定时任务的提示词", { metadata: { source: "cron" } });
    message("t", "u2", "user", '[System Event - CronJob "x"] 到点了');
    message("t", "u3", "user", "<lead-report>干完了</lead-report>", { metadata: { automated: true } });
    message("t", "u4", "user", "我从 Telegram 说的", { metadata: { source: "telegram" } });
    const [s] = read();
    expect(lines(s!.content).map((l) => l.role)).toEqual(["system", "system", "system", "user"]);
    expect(s!.title).toBe("我从 Telegram 说的");
  });

  it("an answer still being written goes up only as far as it can no longer change", () => {
    thread("t", "api:gpt", { generating: true });
    message("t", "u1", "user", "问");
    const parts = [
      { type: "reasoning", text: "想好了", state: "done" },
      { type: "text", text: "第一段" },
      { type: "tool-Bash", state: "input-available", input: { command: "ls" } },
      { type: "text", text: "第二段写到一", state: "streaming" },
    ];
    message("t", "a1", "assistant", parts);
    const partial = read()[0]!.content;
    expect(lines(partial).map((l) => l.type)).toEqual(["user", "reasoning", "assistant"]);

    parts[2] = { ...parts[2]!, state: "output-available", output: "a.ts" } as never;
    parts[3] = { type: "text", text: "第二段写到一半就完了", state: "done" };
    db.prepare("UPDATE chat_messages SET message = ? WHERE id = 'a1'").run(JSON.stringify({ id: "a1", role: "assistant", parts }));
    db.prepare("UPDATE chat_threads SET is_generating = 0").run();
    const full = read()[0]!.content;
    expect(full.startsWith(`${partial}\n`)).toBe(true);
    expect(lines(full).at(-1)!.content).toBe("第二段写到一半就完了");
  });

  it("skips a known thread once it has settled, not while Alma may still be rewriting it", () => {
    thread("t", "api:gpt", { updated: iso(0) });
    exchange("t", "1", "api");
    const known = new Map([["t", AT]]);
    expect(read(known, AT + ALMA_SETTLE_MS - 1)).toHaveLength(1);
    expect(read(known, AT + ALMA_SETTLE_MS + 1)).toHaveLength(0);
    expect(read(new Map([["t", AT - 1]]), AT + ALMA_SETTLE_MS + 1)).toHaveLength(1);
    db.prepare("UPDATE chat_threads SET is_generating = 1").run();
    expect(read(known, AT + ALMA_SETTLE_MS + 1)).toHaveLength(1);
  });

  it("an unreadable or foreign database gives nothing instead of throwing", () => {
    const other = join(home, "other.db");
    writeFileSync(other, "not a database, just some text that is long enough to have a header");
    expect([...readAlmaSessions(other, undefined, { home, env: {} })]).toEqual([]);
    new DatabaseSync(join(home, "empty.db")).close();
    expect([...readAlmaSessions(join(home, "empty.db"), undefined, { home, env: {} })]).toEqual([]);
  });
});

describe("turns another collector already has", () => {
  it("recognizes the CLI behind an ACP command, not a word in its arguments", () => {
    expect(acpCollector("agy", "[]")).toBe("antigravity");
    expect(acpCollector("/usr/local/bin/codex-acp", null)).toBe("codex");
    expect(acpCollector("C:\\x\\claude-code-acp.cmd", "[]")).toBe("claude_code");
    expect(acpCollector("npx", '["-y","@zed-industries/codex-acp@0.9.1"]')).toBe("codex");
    expect(acpCollector("cmd", '["/c","npx","-y","@agentclientprotocol/claude-agent-acp"]')).toBe("claude_code");
    expect(acpCollector("pnpm", '["dlx","acp-extension-claude"]')).toBe("claude_code");
    expect(acpCollector("pi-acp", '["--model","codex"]')).toBeNull();
    expect(acpCollector("npx", '["-y","other-agent","codex"]')).toBeNull();
    expect(acpCollector("npx", "not json")).toBeNull();
    expect(acpCollector(null, null)).toBeNull();
  });

  it("leaves Antigravity, Codex and Claude Code threads to their collectors and keeps API and unknown agents", () => {
    installCli(AGY, CODEX, CLAUDE);
    for (const p of ["agy", "codex", "claude", "api", "pi", "deleted"]) {
      thread(p, `${p}:model`);
      exchange(p, "1", p);
    }
    expect(read().map((s) => s.sessionId).sort()).toEqual(["api", "deleted", "pi"]);
    expect([...readAlmaTitles(home, { env: {} }).keys()].sort()).toEqual(["api", "deleted", "pi"]);
  });

  it("collects them when that CLI's sessions aren't on this computer for its collector", () => {
    installCli(AGY);
    db.prepare("INSERT INTO workspaces (id, path, remote_host_id) VALUES ('far', '/srv/app', 'host-1')").run();
    thread("remote", "agy:m", { workspace: "far" });
    exchange("remote", "1", "agy");
    thread("no-codex", "codex:m");
    exchange("no-codex", "1", "codex");
    thread("local", "agy:m");
    exchange("local", "1", "agy");
    expect(read().map((s) => s.sessionId).sort()).toEqual(["no-codex", "remote"]);

    installCli(CODEX);
    expect(said("no-codex")).toBeNull();
    provider("codex-elsewhere", "acp", "codex-acp", [], { CODEX_HOME: "/elsewhere" });
    thread("moved", "codex-elsewhere:m");
    exchange("moved", "1", "codex-elsewhere");
    expect(said("moved")).toEqual(["问1", "答1"]);
  });

  it("decides turn by turn when the provider was switched mid-thread", () => {
    installCli(AGY);
    thread("t", "api:gpt");
    exchange("t", "1", "agy");
    exchange("t", "2", "api");
    message("t", "stopped", "user", "没等到回答就改口"); // no answer: it went where the next turn went
    exchange("t", "3", "agy");
    exchange("t", "4"); // no usage record yet: the thread's current model answers it
    expect(said("t")).toEqual(["问2", "答2", "问4", "答4"]);

    db.prepare("UPDATE chat_threads SET model = 'agy:gemini'").run();
    expect(said("t")).toEqual(["问2", "答2"]);
  });

  it("works on an Alma version without usage records", () => {
    installCli(AGY);
    db.exec("DROP TABLE usage_records");
    thread("a", "agy:m");
    exchange("a", "1");
    thread("b", "api:m");
    exchange("b", "1");
    expect(read().map((s) => s.sessionId)).toEqual(["b"]);
  });
});

describe("Alma in the watcher and discovery", () => {
  function watcherWith(uploaded: IngestDocument[], titles: unknown[] = [], watchImpl?: typeof watch) {
    const ingest = {
      ingestDocument: async (doc: IngestDocument) => (uploaded.push(doc), { ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
      syncSessionTitles: async (items: unknown[]) => (titles.push(...items), true),
    } as unknown as IngestClient;
    return new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "dev-1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      ingest, () => {}, home, watchImpl,
    );
  }

  it("uploads a thread once, then only what was added", async () => {
    thread("t", "api:gpt", { updated: new Date().toISOString() });
    exchange("t", "1", "api");
    const uploaded: IngestDocument[] = [];
    const watcher = watcherWith(uploaded);
    expect(await watcher.syncSqliteAcp("alma", dbPath, { force: true })).toBe(1);
    expect(await watcher.syncSqliteAcp("alma", dbPath, { force: true })).toBe(0);
    exchange("t", "2", "api");
    expect(await watcher.syncSqliteAcp("alma", dbPath, { force: true })).toBe(1);
    await watcher.dispose();

    expect(uploaded.map((d) => [d.toolId, d.relativePath, d.mode, d.metadata?.session_id])).toEqual([
      ["alma", "sessions/t.jsonl", "full", "t"],
      ["alma", "sessions/t.jsonl", "delta", "t"],
    ]);
    expect(lines(uploaded[1]!.content).map((l) => l.content)).toEqual(["问2", "答2"]);
    expect(uploaded[1]!.offset).toBe(Buffer.byteLength(uploaded[0]!.content));
  });

  it("pushes a thread renamed in Alma", async () => {
    thread("t", "api:gpt", { title: "原标题" });
    exchange("t", "1", "api");
    const titles: unknown[] = [];
    const watcher = watcherWith([], titles);
    expect(await watcher.syncNativeTitles()).toBe(0);
    db.prepare("UPDATE chat_threads SET title = '改过的标题'").run();
    expect(await watcher.syncNativeTitles()).toBe(1);
    await watcher.dispose();
    expect(titles).toEqual([{ tool: "alma", session_id: "t", title: "改过的标题" }]);
  });

  it("discovers Alma with the folders the user opened in it, not the ones it makes for loose chats", async () => {
    const add = db.prepare("INSERT INTO workspaces (id, path, is_temporary, is_session, is_worktree, remote_host_id) VALUES (?, ?, ?, ?, ?, ?)");
    add.run("1", "/work/demo", 0, 0, 0, null);
    add.run("2", join(dirname(dbPath), "workspaces", "default"), 0, 0, 0, null);
    add.run("3", "/work/temp-1", 1, 0, 0, null);
    add.run("4", "/docs/alma/chat-1", 0, 1, 0, null);
    add.run("5", "/work/.worktrees/demo-x", 0, 0, 1, null);
    add.run("6", "/srv/remote", 0, 0, 0, "host-1");
    const found = await discoverAlma({ home, platform: process.platform });
    expect(found).toMatchObject({ id: "alma", name: "Alma", projects: [{ name: "demo" }] });
    expect(await discoverAlma({ home: join(home, "nobody"), platform: process.platform })).toBeNull();
  });

  it("a change of the -shm file alone, which our own reading causes, doesn't start another sync", async () => {
    thread("t", "api:gpt");
    const fired = new Map<string, (event: string, file: string) => void>();
    const watchImpl = (dir: string, _opts: unknown, cb: (event: string, file: string) => void) => {
      fired.set(dir, cb);
      return { on: () => undefined, close: () => undefined };
    };
    const watcher = watcherWith([], [], watchImpl as unknown as typeof watch);
    const inner = watcher as unknown as { ensureSqliteAcpWatchers(): void; sqliteDebounce: Map<string, unknown> };
    inner.ensureSqliteAcpWatchers();
    fired.get(dirname(dbPath))!("change", "chat_threads.db-shm");
    expect(inner.sqliteDebounce.size).toBe(0);
    fired.get(dirname(dbPath))!("change", "chat_threads.db-wal");
    expect(inner.sqliteDebounce.has(dbPath)).toBe(true);
    await watcher.dispose();
  });
});
