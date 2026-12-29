import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { generateUuidV7, healCodexThreadProjects, isEligibleCodexProjectDir } from "../src/codex-sqlite.js";
import { updateCodexStateDb } from "../src/session-sync.js";

const runner = fileURLToPath(new URL("../assets/codex_app.mjs", import.meta.url));
const isWin = process.platform === "win32";

function openTestSqlite(dbPath: string) {
  const sqlite = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => {
          exec: (sql: string) => void;
          prepare: (sql: string) => {
            all: (...args: unknown[]) => Record<string, unknown>[];
            get: (...args: unknown[]) => Record<string, unknown> | undefined;
            run: (...args: unknown[]) => { changes?: number };
          };
          close: () => void;
        };
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync) return null;
  return new sqlite.DatabaseSync(dbPath);
}

function writeMockCodexServer(
  dir: string,
  logPath: string,
  opts: {
    projects?: Array<{ id: string; name: string; roots: Array<{ path: string }> }>;
    rejectExperimental?: boolean;
    rejectProjectIdOnStart?: boolean;
    resumeHasProjectId?: boolean;
  } = {},
): string {
  const bin = join(dir, "mock-codex");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const logPath = ${JSON.stringify(logPath)};
const projects = ${JSON.stringify(opts.projects ?? [])};
const rejectExperimental = ${JSON.stringify(Boolean(opts.rejectExperimental))};
const rejectProjectIdOnStart = ${JSON.stringify(Boolean(opts.rejectProjectIdOnStart))};
const resumeHasProjectId = ${JSON.stringify(Boolean(opts.resumeHasProjectId))};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
let createdSeq = 0;
process.stdin.on("data", (c) => {
  buf += c;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method) fs.appendFileSync(logPath, JSON.stringify({ method: m.method, params: m.params ?? null }) + "\\n");
    if (m.method === "initialize") {
      if (rejectExperimental && m.params?.capabilities?.experimentalApi) {
        send({ id: m.id, error: { code: -32602, message: "experimentalApi unsupported" } });
      } else {
        send({ id: m.id, result: { userAgent: "memento/0.178.0", codexHome: ${JSON.stringify(dir)} } });
      }
    } else if (m.method === "project/list") {
      send({ id: m.id, result: { data: projects, nextCursor: null } });
    } else if (m.method === "project/create") {
      const proj = { id: "proj-created-" + (++createdSeq), name: m.params.name, roots: m.params.roots, metadata: {} };
      projects.push(proj);
      send({ id: m.id, result: { project: proj } });
    } else if (m.method === "thread/start") {
      if (rejectProjectIdOnStart && m.params?.projectId) {
        send({ id: m.id, error: { code: -32602, message: "unknown field projectId" } });
      } else {
        send({ id: m.id, result: { thread: { id: "th-new", projectId: m.params?.projectId ?? null }, model: "gpt-6.3-astra" } });
      }
    } else if (m.method === "thread/resume") {
      send({ id: m.id, result: { thread: { id: m.params.threadId, projectId: resumeHasProjectId ? "proj-existing" : null }, model: "gpt-6.3-astra" } });
    } else if (m.method === "thread/metadata/update") {
      send({ id: m.id, result: {} });
    } else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu-1" } } });
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId: m.params.threadId, turnId: "tu-1", item: { id: "msg-1", type: "agentMessage", text: "ok" } } });
        send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: "tu-1", status: "completed" } } });
      }, 20);
    }
  }
});
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return bin;
}

function runCodexRunner(cliArgs: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [runner, ...cliArgs], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c));
    proc.stderr.on("data", (c) => (stderr += c));
    proc.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Codex project binding & self-healing", () => {
  it.skipIf(isWin)("codex_app.mjs matches existing project, auto-creates missing local project, binds resumed threads, and skips temp/mirror dirs", async () => {
    const base = mkdtempSync(join(tmpdir(), "memento-codex-proj-"));
    try {
      const fakeHome = join(base, "home");
      const existingRepo = join(fakeHome, "dev", "memento");
      const existingSubdir = join(existingRepo, "apps", "web");
      const newRepo = join(fakeHome, "dev", "chemical-mass");
      const mirrorDir = join(fakeHome, ".memento", "workspaces", "mirror-1");
      mkdirSync(existingSubdir, { recursive: true });
      mkdirSync(newRepo, { recursive: true });
      mkdirSync(mirrorDir, { recursive: true });
      const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };

      // 1) Subdirectory of existing project matches without creating a duplicate project
      const log1 = join(base, "rpc1.jsonl");
      const bin1 = writeMockCodexServer(base, log1, {
        projects: [{ id: "proj-memento", name: "memento", roots: [{ path: existingRepo }] }],
      });
      const r1 = await runCodexRunner(["--codex", bin1, "-C", existingSubdir, "--", "检查状态"], env);
      expect(r1.code).toBe(0);
      const calls1 = readFileSync(log1, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls1.some((c) => c.method === "project/create")).toBe(false);
      expect(calls1.find((c) => c.method === "thread/start")?.params?.projectId).toBe("proj-memento");

      // 2) Missing real local project (chemical-mass) is auto-created via project/create and bound on thread/start
      const log2 = join(base, "rpc2.jsonl");
      const bin2 = writeMockCodexServer(base, log2, { projects: [] });
      const r2 = await runCodexRunner(["--codex", bin2, "-C", newRepo, "--", "这个项目是在做什么"], env);
      expect(r2.code).toBe(0);
      const calls2 = readFileSync(log2, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const createCall = calls2.find((c) => c.method === "project/create");
      expect(createCall?.params?.name).toBe("chemical-mass");
      expect(realpathSync(createCall?.params?.roots?.[0]?.path)).toBe(realpathSync(newRepo));
      expect(calls2.find((c) => c.method === "thread/start")?.params?.projectId).toBe("proj-created-1");

      // 3) Resuming an ungrouped thread moves it out of "最近" via thread/metadata/update
      const log3 = join(base, "rpc3.jsonl");
      const bin3 = writeMockCodexServer(base, log3, {
        projects: [{ id: "proj-chem", name: "chemical-mass", roots: [{ path: newRepo }] }],
        resumeHasProjectId: false,
      });
      const r3 = await runCodexRunner(["--codex", bin3, "-C", newRepo, "--resume", "01a28e25-be79-7480-b6ac-dca4f7fe9c02", "--", "继续"], env);
      expect(r3.code).toBe(0);
      const calls3 = readFileSync(log3, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls3.find((c) => c.method === "thread/metadata/update")?.params).toEqual({
        threadId: "01a28e25-be79-7480-b6ac-dca4f7fe9c02",
        projectId: "proj-chem",
      });

      // 4) Remote workspace mirror dir MUST NOT create a junk project in Codex sidebar
      const log4 = join(base, "rpc4.jsonl");
      const bin4 = writeMockCodexServer(base, log4, { projects: [] });
      const r4 = await runCodexRunner(["--codex", bin4, "-C", mirrorDir, "--", "远程任务"], env);
      expect(r4.code).toBe(0);
      const calls4 = readFileSync(log4, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls4.some((c) => c.method === "project/create")).toBe(false);
      expect(calls4.find((c) => c.method === "thread/start")?.params?.projectId).toBeUndefined();

      // 5) Graceful fallback when older CLI rejects experimentalApi or projectId
      const log5 = join(base, "rpc5.jsonl");
      const bin5 = writeMockCodexServer(base, log5, { rejectExperimental: true });
      const r5 = await runCodexRunner(["--codex", bin5, "-C", newRepo, "--", "兼容旧版"], env);
      expect(r5.code).toBe(0);
      const calls5 = readFileSync(log5, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls5.filter((c) => c.method === "initialize")).toHaveLength(2);
      expect(calls5.some((c) => c.method === "project/list")).toBe(false);

      const log6 = join(base, "rpc6.jsonl");
      const bin6 = writeMockCodexServer(base, log6, {
        projects: [{ id: "proj-chem", name: "chemical-mass", roots: [{ path: newRepo }] }],
        rejectProjectIdOnStart: true,
      });
      const r6 = await runCodexRunner(["--codex", bin6, "-C", newRepo, "--", "降级绑定"], env);
      expect(r6.code).toBe(0);
      const calls6 = readFileSync(log6, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(calls6.filter((c) => c.method === "thread/start")).toHaveLength(2);
      expect(calls6.find((c) => c.method === "thread/metadata/update")?.params?.projectId).toBe("proj-chem");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("healCodexThreadProjects and updateCodexStateDb bind ungrouped threads, auto-register memento projects, and stay idempotent", () => {
    const base = mkdtempSync(join(tmpdir(), "memento-codex-heal-"));
    try {
      const fakeHome = join(base, "home");
      const codexDir = join(fakeHome, ".codex");
      const existingProj = join(fakeHome, "dev", "memento");
      const newProj = join(fakeHome, "dev", "chemical-mass");
      const mirrorDir = join(fakeHome, ".memento", "workspaces", "mirror-2");
      mkdirSync(codexDir, { recursive: true });
      mkdirSync(existingProj, { recursive: true });
      mkdirSync(newProj, { recursive: true });
      mkdirSync(mirrorDir, { recursive: true });

      expect(isEligibleCodexProjectDir(newProj, fakeHome)).toBe(true);
      expect(isEligibleCodexProjectDir(fakeHome, fakeHome)).toBe(false);
      expect(isEligibleCodexProjectDir(mirrorDir, fakeHome)).toBe(false);
      expect(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generateUuidV7())).toBe(true);

      const dbPath = join(codexDir, "state_5.sqlite");
      const db = openTestSqlite(dbPath);
      if (!db) return;
      try {
        db.exec(`
          CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', position INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
          CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY (project_id, position));
          CREATE TABLE project_idempotency_keys (key TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
          CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, project_id TEXT, source TEXT NOT NULL, originator TEXT, archived INTEGER NOT NULL DEFAULT 0, attached_thread_parent_id TEXT);
        `);
        db.prepare("INSERT INTO projects VALUES (?, ?, '{}', 0, 1000, 1000)").run("proj-memento", "memento");
        db.prepare("INSERT INTO project_roots VALUES (?, 0, ?)").run("proj-memento", existingProj);
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL, 'vscode', 'memento', 0, NULL)").run("th-memento", "/r/1.jsonl", existingProj);
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL, 'vscode', 'memento', 0, NULL)").run("th-chem", "/r/2.jsonl", newProj);
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL, 'vscode', 'memento', 0, NULL)").run("th-mirror", "/r/3.jsonl", mirrorDir);
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL, '{\"subagent\":{}}', 'memento', 0, 'th-memento')").run("th-sub", "/r/4.jsonl", existingProj);
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, NULL, 'vscode', 'memento', 0, NULL)").run("th-sync", "/r/5.jsonl", "/old/path");
      } finally {
        db.close();
      }

      expect(healCodexThreadProjects(fakeHome)).toBe(2);
      // Idempotent second run
      expect(healCodexThreadProjects(fakeHome)).toBe(0);

      // Cross-device updateCodexStateDb also binds project_id
      expect(updateCodexStateDb(fakeHome, "th-sync", "/r/5-new.jsonl", existingProj)).toBe(true);

      const checkDb = openTestSqlite(dbPath)!;
      try {
        const rows = new Map(
          checkDb.prepare("SELECT id, project_id FROM threads").all().map((r) => [String(r.id), r.project_id ? String(r.project_id) : null]),
        );
        expect(rows.get("th-memento")).toBe("proj-memento");
        expect(rows.get("th-chem")).toBeTruthy();
        expect(rows.get("th-chem")).not.toBe("proj-memento");
        expect(rows.get("th-mirror")).toBeNull();
        expect(rows.get("th-sub")).toBeNull();
        expect(rows.get("th-sync")).toBe("proj-memento");

        const projs = checkDb.prepare("SELECT name FROM projects ORDER BY position ASC").all().map((r) => String(r.name));
        expect(projs).toEqual(["memento", "chemical-mass"]);
      } finally {
        checkDb.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
