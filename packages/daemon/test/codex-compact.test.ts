import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CODEX_IDLE_COMPACT_MIN_TOKENS,
  CodexIdleCompactor,
  codexIdleCompactPolicy,
  findSessionActivityMs,
  isSafeCodexExecutablePath,
  isSafeCodexModelName,
  isSafeCodexSessionId,
  type CodexIdleCompactJob,
} from "../src/codex-compact.js";

const isWin = process.platform === "win32";
const realRunner = fileURLToPath(new URL("../assets/codex_app.mjs", import.meta.url));
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "codex_compact_"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("Codex idle compaction policy & validators", () => {
  it("evaluates environment overrides accurately", () => {
    expect(codexIdleCompactPolicy({})).toEqual({ on: true, minTokens: CODEX_IDLE_COMPACT_MIN_TOKENS });
    expect(codexIdleCompactPolicy({ MEMENTO_CODEX_IDLE_COMPACT_MIN_TOKENS: "150000" })).toEqual({ on: true, minTokens: 150_000 });
    expect(codexIdleCompactPolicy({ DISABLE_COMPACT: "1" }).on).toBe(false);
    expect(codexIdleCompactPolicy({ MEMENTO_DISABLE_CODEX_IDLE_COMPACT: "true" }).on).toBe(false);
    expect(codexIdleCompactPolicy({ MEMENTO_CODEX_IDLE_COMPACT_MIN_TOKENS: "-5" }).minTokens).toBe(CODEX_IDLE_COMPACT_MIN_TOKENS);
  });

  it("validates session IDs, model names, and executable paths against injection", () => {
    expect(isSafeCodexSessionId("019c1234-5678-7abc-def0-1234567890ab")).toBe(true);
    expect(isSafeCodexSessionId("th_123.abc")).toBe(true);
    for (const bad of ["", "-x", "--compact-only", "../etc/passwd", "a;rm -rf /", "a b", "a\nb", "a\0b"]) {
      expect(isSafeCodexSessionId(bad), `bad sessionId ${JSON.stringify(bad)}`).toBe(false);
    }

    expect(isSafeCodexModelName("gpt-5.4")).toBe(true);
    expect(isSafeCodexModelName("openai/gpt-5.4-codex:high")).toBe(true);
    for (const bad of ["", "--eval", "gpt-5;whoami", "gpt 5", "gpt\n5"]) {
      expect(isSafeCodexModelName(bad), `bad model ${JSON.stringify(bad)}`).toBe(false);
    }

    expect(isSafeCodexExecutablePath("/opt/homebrew/bin/codex")).toBe(true);
    expect(isSafeCodexExecutablePath("C:\\Users\\alice\\codex.cmd")).toBe(true);
    expect(isSafeCodexExecutablePath("")).toBe(false);
    expect(isSafeCodexExecutablePath("/usr/bin/codex\nrm -rf /")).toBe(false);
    expect(isSafeCodexExecutablePath("C:\\Users\\a&calc\\codex.cmd")).toBe(false);
  });

  it("finds latest activity timestamp across rollout .jsonl, .jsonl.zst, and state_*.sqlite", async () => {
    const home = join(tmp, "home");
    const sessionsDir = join(home, ".codex", "sessions", "2026", "12", "29");
    mkdirSync(sessionsDir, { recursive: true });

    const rolloutJsonl = join(sessionsDir, "rollout-2026-12-29T01-00-00-sess-a.jsonl");
    writeFileSync(rolloutJsonl, '{"type":"session_meta"}\n');
    const t1 = new Date(1_760_000_000_000);
    utimesSync(rolloutJsonl, t1, t1);
    expect(await findSessionActivityMs("sess-a", home)).toBeCloseTo(1_760_000_000_000, -2);

    const rolloutZst = join(sessionsDir, "rollout-2026-12-29T02-00-00-sess-b.jsonl.zst");
    writeFileSync(rolloutZst, "compressed");
    const t2 = new Date(1_760_000_500_000);
    utimesSync(rolloutZst, t2, t2);
    expect(await findSessionActivityMs("sess-b", home)).toBeCloseTo(1_760_000_500_000, -2);

    // Also test state_5.sqlite if node:sqlite is available in this runtime
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => { exec: (sql: string) => void; close: () => void };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (sqlite?.DatabaseSync) {
      const dbPath = join(home, ".codex", "state_5.sqlite");
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER, updated_at_ms INTEGER)");
        db.exec("INSERT INTO threads (id, updated_at, updated_at_ms) VALUES ('sess-a', 1760000100, 1760000999123)");
        db.exec("INSERT INTO threads (id, updated_at, updated_at_ms) VALUES ('sess-db-only', 1760000200, NULL)");
      } finally {
        db.close();
      }
      expect(await findSessionActivityMs("sess-a", home)).toBe(1_760_000_999_123);
      expect(await findSessionActivityMs("sess-db-only", home)).toBe(1_760_000_200_000);
    }
  });
});

describe("CodexIdleCompactor lifecycle", () => {
  it.skipIf(isWin)("executes --compact-only via codex_app.mjs, skips active/small/disabled sessions", async () => {
    const home = join(tmp, "home");
    const sessionsDir = join(home, ".codex", "sessions", "2026", "12", "29");
    mkdirSync(sessionsDir, { recursive: true });

    const s1 = join(sessionsDir, "rollout-2026-12-29-s1.jsonl");
    const s2 = join(sessionsDir, "rollout-2026-12-29-s2.jsonl");
    const s3 = join(sessionsDir, "rollout-2026-12-29-s3.jsonl");
    const s4 = join(sessionsDir, "rollout-2026-12-29-s4.jsonl");
    for (const f of [s1, s2, s3, s4]) writeFileSync(f, "{}\n");

    const compactedLog = join(tmp, "compacted.jsonl");
    const mockCodex = join(tmp, "mock-codex");
    writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const notify = (method, params) => send({ method, params });
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/resume") {
      fs.appendFileSync(${JSON.stringify(compactedLog)}, JSON.stringify({ method: m.method, params: m.params }) + "\\n");
      send({ id: m.id, result: { thread: { id: m.params.threadId }, model: m.params.model || "gpt-5.4" } });
      notify("thread/tokenUsage/updated", {
        threadId: m.params.threadId,
        tokenUsage: { total: { inputTokens: 240000, outputTokens: 2000 }, last: { totalTokens: 240000 } },
      });
    } else if (m.method === "thread/compact/start") {
      fs.appendFileSync(${JSON.stringify(compactedLog)}, JSON.stringify({ method: m.method, params: m.params }) + "\\n");
      send({ id: m.id, result: {} });
      notify("thread/compacted", { threadId: m.params.threadId, turnId: "ct1" });
    }
  }
});
`,
    );
    chmodSync(mockCodex, 0o755);

    const logs: string[] = [];
    const compactor = new CodexIdleCompactor((m) => logs.push(m), { afterMs: 120, home });
    const base: Omit<CodexIdleCompactJob, "sessionId"> = {
      cwd: tmp,
      codexBin: mockCodex,
      runnerPath: realRunner,
      model: "gpt-5.4",
      env: { PATH: process.env.PATH ?? "" },
      contextTokens: 250_000,
    };

    // s1: eligible and stays idle -> compacts!
    await compactor.schedule({ ...base, sessionId: "s1" });
    // s2: rollout mtime advances before fire -> skipped!
    await compactor.schedule({ ...base, sessionId: "s2" });
    const later = new Date(Date.now() + 5000);
    utimesSync(s2, later, later);
    // s3: below minTokens -> never scheduled!
    await compactor.schedule({ ...base, sessionId: "s3", contextTokens: 50_000 });
    // s4: disabled via env -> never scheduled!
    await compactor.schedule({ ...base, sessionId: "s4", env: { ...base.env, MEMENTO_DISABLE_CODEX_IDLE_COMPACT: "1" } });

    await new Promise((r) => setTimeout(r, 1200));

    const calls = readFileSync(compactedLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
    expect(calls.filter((c) => c.method === "thread/compact/start").map((c) => c.params.threadId)).toEqual(["s1"]);
    expect(calls.find((c) => c.method === "thread/resume")?.params.model).toBe("gpt-5.4");
    expect(logs.some((l) => l.includes("s1") && l.includes("240000"))).toBe(true);
    compactor.dispose();
  }, 20_000);

  it("cancels a pending compaction timer when a new turn starts", async () => {
    const logs: string[] = [];
    const marker = join(tmp, "should-not-run");
    const mockRunner = join(tmp, "runner.mjs");
    writeFileSync(mockRunner, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`);
    const compactor = new CodexIdleCompactor((m) => logs.push(m), {
      afterMs: 80,
      findActivityMs: async () => 1_760_000_000_000,
    });

    await compactor.schedule({
      sessionId: "s-cancel",
      cwd: tmp,
      codexBin: "/usr/bin/codex",
      runnerPath: mockRunner,
      env: {},
      contextTokens: 300_000,
    });
    compactor.cancel("s-cancel");
    await new Promise((r) => setTimeout(r, 250));

    expect(existsSync(marker)).toBe(false);
    expect(logs).toEqual([]);
    compactor.dispose();
  });

  it("passes expected args and ELECTRON_RUN_AS_NODE=1 to a mock runner", async () => {
    const capturedPath = join(tmp, "captured.json");
    const mockRunner = join(tmp, "mock-runner.mjs");
    writeFileSync(
      mockRunner,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
}));
process.stdout.write(JSON.stringify({ type: "compact.completed", thread_id: "s-mock", pre_tokens: 215000 }) + "\\n");
`,
    );

    const logs: string[] = [];
    const compactor = new CodexIdleCompactor((m) => logs.push(m), {
      afterMs: 30,
      findActivityMs: async () => 1_760_000_000_000,
    });
    await compactor.schedule({
      sessionId: "s-mock",
      cwd: tmp,
      codexBin: "/opt/bin/codex",
      runnerPath: mockRunner,
      model: "gpt-5.4",
      env: {},
      contextTokens: 215_000,
    });

    for (let i = 0; i < 40 && !existsSync(capturedPath); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(existsSync(capturedPath)).toBe(true);
    const captured = JSON.parse(readFileSync(capturedPath, "utf8")) as { argv: string[]; electronRunAsNode: string };
    expect(captured.electronRunAsNode).toBe("1");
    expect(captured.argv).toEqual([
      "--codex",
      "/opt/bin/codex",
      "-C",
      tmp,
      "--resume",
      "s-mock",
      "--model",
      "gpt-5.4",
      "--compact-only",
    ]);

    for (let i = 0; i < 40 && logs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(logs.some((l) => l.includes("s-mock") && l.includes("215000"))).toBe(true);
    compactor.dispose();
  });

  it("rejects unsafe sessionId, model, codexBin, and runnerPath without spawning", async () => {
    const marker = join(tmp, "unsafe-spawned");
    const canaryRunner = join(tmp, "canary.mjs");
    writeFileSync(canaryRunner, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`);

    const logs: string[] = [];
    const compactor = new CodexIdleCompactor((m) => logs.push(m), {
      afterMs: 10,
      findActivityMs: async () => 1_760_000_000_000,
    });
    const base: CodexIdleCompactJob = {
      sessionId: "s-safe",
      cwd: tmp,
      codexBin: "/usr/bin/codex",
      runnerPath: canaryRunner,
      model: "gpt-5.4",
      env: {},
      contextTokens: 300_000,
    };
    const badJobs: CodexIdleCompactJob[] = [
      { ...base, sessionId: "--eval" },
      { ...base, sessionId: "a;whoami" },
      { ...base, model: "--bad" },
      { ...base, codexBin: "C:\\a&calc\\codex.cmd" },
      { ...base, runnerPath: `${canaryRunner}\nrm -rf /` },
    ];
    for (const job of badJobs) {
      await compactor.schedule(job);
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(marker)).toBe(false);
    expect(logs.length).toBeGreaterThanOrEqual(badJobs.length);
    compactor.dispose();
  });

  it.skipIf(isWin)("cancelling an active compaction kills the detached process tree including grandchildren", async () => {
    const gcPidFile = join(tmp, "gc.pid");
    const slowRunner = join(tmp, "slow-runner.mjs");
    writeFileSync(
      slowRunner,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
setInterval(() => {}, 60000);
`,
    );

    const logs: string[] = [];
    const compactor = new CodexIdleCompactor((m) => logs.push(m), {
      afterMs: 20,
      findActivityMs: async () => 1_760_000_000_000,
    });
    await compactor.schedule({
      sessionId: "s-tree",
      cwd: tmp,
      codexBin: "/usr/bin/codex",
      runnerPath: slowRunner,
      env: { PATH: process.env.PATH ?? "" },
      contextTokens: 300_000,
    });

    for (let i = 0; i < 60 && !existsSync(gcPidFile); i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(existsSync(gcPidFile)).toBe(true);
    const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
    expect(gcPid).toBeGreaterThan(0);

    compactor.cancel("s-tree");
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(gcPid); i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(alive(gcPid)).toBe(false);
    expect(logs.some((l) => l.includes("s-tree") && l.includes("stopped"))).toBe(true);
    compactor.dispose();
  }, 15_000);
});
