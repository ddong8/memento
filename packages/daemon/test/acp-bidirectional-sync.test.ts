import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readKiroSessions, readOpenCodeSessions } from "../src/acp-sync.js";
import { discoverCopilotCli, discoverGeminiCli, discoverKiroCli, discoverOpenCode } from "../src/discovery.js";
import type { IngestClient, IngestDocument } from "../src/ingest.js";
import { FileWatcher, isWatchedFile, relativePathFor, sessionMetadata, watchTargets } from "../src/watcher.js";

const temps: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "memento-acp-sync-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function openSqlite(dbPath: string) {
  const mod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => {
          exec: (sql: string) => void;
          prepare: (sql: string) => { run: (...args: unknown[]) => void };
          close: () => void;
        };
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  return mod?.DatabaseSync ? new mod.DatabaseSync(dbPath) : null;
}

describe("universal ACP native session discovery, watching & metadata extraction", () => {
  it("filters Cursor to agent-transcripts JSONL and extracts session id, project and title", () => {
    const home = tempHome();
    const transcript = join(home, ".cursor", "projects", "Users-me-dev-demo", "agent-transcripts", "048cc5af-b9e1-4e6f-b9cc-13b77c1bb4fb", "048cc5af-b9e1-4e6f-b9cc-13b77c1bb4fb.jsonl");
    const mcpJunk = join(home, ".cursor", "projects", "Users-me-dev-demo", "mcps", "cursor-ide-browser", "SERVER_METADATA.json");

    expect(isWatchedFile(transcript, "cursor", home)).toBe(true);
    expect(isWatchedFile(mcpJunk, "cursor", home)).toBe(false);

    const rel = relativePathFor(transcript, "cursor");
    expect(rel).toBe("projects/Users-me-dev-demo/agent-transcripts/048cc5af-b9e1-4e6f-b9cc-13b77c1bb4fb/048cc5af-b9e1-4e6f-b9cc-13b77c1bb4fb.jsonl");

    const lines = [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>\n分析 Cursor 同步链路\n</user_query>" }] } }),
    ];
    const meta = sessionMetadata(transcript, "cursor", rel, lines, home);
    expect(meta.session_id).toBe("048cc5af-b9e1-4e6f-b9cc-13b77c1bb4fb");
    expect(meta.project_hash).toBe("demo");
    expect(meta.title).toBe("分析 Cursor 同步链路");
  });

  it("discovers Gemini CLI projects, watches chats JSONL/JSON, and extracts real sessionId & clean title", async () => {
    const home = tempHome();
    const projDir = join(home, ".gemini", "tmp", "memento");
    const chatsDir = join(projDir, "chats");
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(join(projDir, ".project_root"), "/Users/me/dev/memento\n");
    const jsonlFile = join(chatsDir, "session-2026-12-06T00-10-abc123.jsonl");
    const jsonFile = join(chatsDir, "session-2026-12-05T10-00-old.json");
    const logNoise = join(projDir, "logs", "debug.jsonl");

    expect(isWatchedFile(jsonlFile, "gemini", home)).toBe(true);
    expect(isWatchedFile(jsonFile, "gemini", home)).toBe(true);
    expect(isWatchedFile(logNoise, "gemini", home)).toBe(false);

    const discovered = await discoverGeminiCli({ home, platform: "darwin" });
    expect(discovered?.id).toBe("gemini");
    expect(discovered?.projects).toEqual([{ name: "memento", path: "/Users/me/dev/memento", metadata: { hash: "memento" } }]);

    const targets = watchTargets({ gemini: discovered! }, [], home);
    expect(targets.get(join(home, ".gemini", "tmp"))).toBe("gemini");

    const head = [
      JSON.stringify({ sessionId: "gem-real-uuid-1234", projectHash: "abc", startTime: "2026-12-06T00:10:00Z" }),
      JSON.stringify({
        $set: {
          messages: [
            { id: "m1", type: "user", content: [{ text: "<session_context>\nboilerplate\n</session_context>\n\n帮我重构路由" }] },
          ],
        },
      }),
    ];
    const rel = relativePathFor(jsonlFile, "gemini");
    expect(rel).toBe("tmp/memento/chats/session-2026-12-06T00-10-abc123.jsonl");
    expect(relativePathFor("/tmp/runner/.gemini/tmp/memento/chats/session-1.jsonl", "gemini")).toBe("tmp/memento/chats/session-1.jsonl");
    const meta = sessionMetadata(jsonlFile, "gemini", rel, head, home);
    expect(meta.session_id).toBe("gem-real-uuid-1234");
    expect(meta.project_path).toBe("/Users/me/dev/memento");
    expect(meta.project_hash).toBe("memento");
    expect(meta.title).toBe("帮我重构路由");
  });

  it("discovers Copilot CLI sessions, watches events.jsonl, and extracts sessionId, cwd and title", async () => {
    const home = tempHome();
    const sid = "99887766-1111-2222-3333-444455556666";
    const sessDir = join(home, ".copilot", "session-state", sid);
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "workspace.yaml"), "cwd: /Users/me/dev/copilot-proj\ngit_root: /Users/me/dev/copilot-proj\n");
    const eventsFile = join(sessDir, "events.jsonl");

    const discovered = await discoverCopilotCli({ home, platform: "darwin" });
    expect(discovered?.id).toBe("copilot");
    expect(discovered?.projects).toEqual([{ name: "copilot-proj", path: "/Users/me/dev/copilot-proj" }]);
    expect(isWatchedFile(eventsFile, "copilot", home)).toBe(true);
    expect(relativePathFor(eventsFile, "copilot")).toBe(`session-state/${sid}/events.jsonl`);

    const lines = [
      JSON.stringify({ type: "session.start", data: { sessionId: sid, cwd: "/Users/me/dev/copilot-proj" }, timestamp: "2026-12-06T00:00:00Z" }),
      JSON.stringify({ type: "user.message", data: { content: "修一下单测" }, timestamp: "2026-12-06T00:00:01Z" }),
    ];
    const meta = sessionMetadata(eventsFile, "copilot", `session-state/${sid}/events.jsonl`, lines, home);
    expect(meta.session_id).toBe(sid);
    expect(meta.project_path).toBe("/Users/me/dev/copilot-proj");
    expect(meta.project_hash).toBe("copilot-proj");
    expect(meta.title).toBe("修一下单测");
  });

  it("reads OpenCode & Kiro SQLite stores and uploads only changed sessions via FileWatcher.syncSqliteAcp", async () => {
    const home = tempHome();
    const ocDir = join(home, ".local", "share", "opencode");
    const kiroDir = join(home, ".kiro");
    mkdirSync(ocDir, { recursive: true });
    mkdirSync(kiroDir, { recursive: true });

    const ocDbPath = join(ocDir, "opencode.db");
    const ocDb = openSqlite(ocDbPath);
    if (!ocDb) return; // skip on runtimes without node:sqlite
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER);
    `);
    ocDb.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_oc_1", "/Users/me/dev/oc-repo", "OpenCode 对话", 1700000000000, 1700000005000);
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses_oc_1", JSON.stringify({ role: "user", time: { created: 1700000001000 } }), 1700000001000);
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p1", "m1", JSON.stringify({ type: "text", text: "检查构建脚本" }), 1700000001000);
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "ses_oc_1", JSON.stringify({ role: "assistant", time: { created: 1700000003000 } }), 1700000003000);
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2", "m2", JSON.stringify({ type: "reasoning", text: "先看 package.json" }), 1700000003000);
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p3", "m2", JSON.stringify({ type: "tool", tool: "read", state: { status: "completed", input: { path: "package.json" }, output: "{}" } }), 1700000003500);
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p4", "m2", JSON.stringify({ type: "text", text: "构建脚本正常" }), 1700000004000);
    ocDb.close();

    const kiroDbPath = join(kiroDir, "data.sqlite3");
    const kiroDb = openSqlite(kiroDbPath)!;
    kiroDb.exec(`CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT PRIMARY KEY, value TEXT, created_at INTEGER, updated_at INTEGER);`);
    const kiroState = {
      conversation_id: "kiro-conv-1",
      history: [
        {
          user: { content: { Prompt: { prompt: "帮我查一下 Kiro 配置" } }, timestamp: "2026-12-06T00:01:00Z" },
          assistant: { Response: { content: "已经查到配置。" }, timestamp: "2026-12-06T00:01:05Z" },
        },
      ],
    };
    kiroDb.prepare("INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)").run("/Users/me/dev/kiro-repo", "kiro-conv-1", JSON.stringify(kiroState), 1700000000000, 1700000010000);
    kiroDb.close();

    const ocSessions = readOpenCodeSessions(ocDbPath);
    expect(ocSessions).toHaveLength(1);
    expect(ocSessions[0]).toMatchObject({ toolId: "opencode", sessionId: "ses_oc_1", title: "OpenCode 对话", project: "oc-repo" });
    expect(ocSessions[0]!.content).toContain("检查构建脚本");
    expect(ocSessions[0]!.content).toContain("构建脚本正常");
    // Known updatedMs skips unchanged OpenCode sessions cleanly without re-querying children
    expect(readOpenCodeSessions(ocDbPath, new Map([["ses_oc_1", 1700000005000]]))).toEqual([]);
    expect(readOpenCodeSessions(ocDbPath, new Map([["ses_oc_1", 1700000004000]]))).toHaveLength(1);

    const kiroSessions = readKiroSessions(kiroDbPath);
    expect(kiroSessions).toHaveLength(1);
    expect(kiroSessions[0]).toMatchObject({ toolId: "kiro", sessionId: "kiro-conv-1", title: "帮我查一下 Kiro 配置", project: "kiro-repo" });
    expect(kiroSessions[0]!.content).toContain("已经查到配置");
    // Known updatedMs skips unchanged Kiro rows before fetching/parsing JSON blobs
    expect(readKiroSessions(kiroDbPath, new Map([["kiro-conv-1", 1700000010000]]))).toEqual([]);
    expect(readKiroSessions(kiroDbPath, new Map([["kiro-conv-1", 1700000009000]]))).toHaveLength(1);

    expect((await discoverOpenCode({ home, platform: "linux" }))?.projects).toEqual([{ name: "oc-repo", path: "/Users/me/dev/oc-repo" }]);
    expect((await discoverKiroCli({ home, platform: "linux" }))?.projects).toEqual([{ name: "kiro-repo", path: "/Users/me/dev/kiro-repo" }]);

    const uploaded: IngestDocument[] = [];
    const fakeIngest = {
      ingestDocument: async (doc: IngestDocument) => {
        uploaded.push(doc);
        return { ok: true };
      },
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    const watcher = new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "dev-1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );
    expect(await watcher.syncSqliteAcp("opencode", ocDbPath)).toBe(1);
    expect(await watcher.syncSqliteAcp("opencode", ocDbPath)).toBe(0); // unchanged skipped
    expect(await watcher.syncSqliteAcp("kiro", kiroDbPath)).toBe(1);
    expect(uploaded.map((d) => [d.toolId, d.relativePath, d.metadata?.session_id])).toEqual([
      ["opencode", "sessions/ses_oc_1.jsonl", "ses_oc_1"],
      ["kiro", "sessions/kiro-conv-1.jsonl", "kiro-conv-1"],
    ]);
    await watcher.dispose();
  });

  it("detects out-of-band native renames in Codex, WorkBuddy, and Antigravity and syncs only changed titles via FileWatcher.syncNativeTitles", async () => {
    const home = tempHome();
    // 1) Codex index + state DB
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: "cx-1", thread_name: "Codex 原标题", updated_at: "2026-12-06T00:00:00Z" })}\n`,
    );
    // 2) WorkBuddy DB
    const wbDir = join(home, ".workbuddy");
    mkdirSync(wbDir, { recursive: true });
    const wbDb = openSqlite(join(wbDir, "workbuddy.db"));
    if (wbDb) {
      wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT);");
      wbDb.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("wb-1", "WB 原标题", "");
      wbDb.close();
    }
    // 3) Antigravity DB
    const agyDir = join(home, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const agyDb = openSqlite(join(agyDir, "conversation_summaries.db"));
    if (agyDb) {
      agyDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);");
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-1", "AGY 原标题");
      agyDb.close();
    }

    const pushed: Array<{ tool: string; session_id: string; title: string }[]> = [];
    const fakeIngest = {
      ingestDocument: async () => ({ ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
      syncSessionTitles: async (items: { tool: string; session_id: string; title: string }[]) => {
        pushed.push(items);
        return true;
      },
    } as unknown as IngestClient;

    const watcher = new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "dev-1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );

    // First call seeds baseline without flooding historical titles
    expect(await watcher.syncNativeTitles()).toBe(0);
    expect(pushed).toHaveLength(0);

    // Now simulate native Desktop renames in Codex, WorkBuddy, and Antigravity
    writeFileSync(
      join(codexDir, "session_index.jsonl"),
      [
        JSON.stringify({ id: "cx-1", thread_name: "Codex 原标题", updated_at: "2026-12-06T00:00:00Z" }),
        JSON.stringify({ id: "cx-1", thread_name: "Codex 原生改名", updated_at: "2026-12-06T00:05:00Z" }),
      ].join("\n") + "\n",
    );
    const wbDb2 = openSqlite(join(wbDir, "workbuddy.db"));
    if (wbDb2) {
      wbDb2.prepare("UPDATE sessions SET custom_title = ? WHERE id = ?").run("WB 桌面改名", "wb-1");
      wbDb2.close();
    }
    const agyDb2 = openSqlite(join(agyDir, "conversation_summaries.db"));
    if (agyDb2) {
      agyDb2.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("AGY 桌面改名", "agy-1");
      agyDb2.close();
    }

    const count = await watcher.syncNativeTitles();
    expect(count).toBe(wbDb2 ? 3 : 1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContainEqual({ tool: "codex", session_id: "cx-1", title: "Codex 原生改名" });
    if (wbDb2) {
      expect(pushed[0]).toContainEqual({ tool: "workbuddy", session_id: "wb-1", title: "WB 桌面改名" });
      expect(pushed[0]).toContainEqual({ tool: "antigravity", session_id: "agy-1", title: "AGY 桌面改名" });
    }
    // Second call with no further changes sends nothing
    expect(await watcher.syncNativeTitles()).toBe(0);
    await watcher.dispose();
  });
});
