import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CollectorConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { resetExecutionEnvironmentCache } from "../src/exec-env.js";
import { IngestClient } from "../src/ingest.js";
import { applyProfileInjection } from "../src/profile-inject.js";
import { isGroupAlive } from "../src/process-tree.js";
import {
  invalidateCodexRateLimitsCache,
  probeAntigravityCliQuota,
  probeClaudeCodeQuota,
  readCodexRateLimits,
  resetAntigravityCliQuotaState,
  resetClaudeQuotaCache,
  resetCodexRateLimits,
} from "../src/quotas.js";
import { applySkillInjection } from "../src/skill-inject.js";
import { TaskRunner } from "../src/task-runner.js";
import type { CollectStats } from "../src/watcher.js";
import { NativeTitleSyncer } from "../src/watcher/native-titles-sync.js";

const CODEX_RUNNER = fileURLToPath(new URL("../assets/codex_app.mjs", import.meta.url));
const ACP_RUNNER = fileURLToPath(new URL("../assets/acp_runner.mjs", import.meta.url));
const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

const temps: string[] = [];
function tempDir(prefix = "memento-w5-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<CollectorConfig> = {}): CollectorConfig {
  return {
    serverUrl: "https://mem.example.com",
    token: "test-daemon-token",
    deviceId: "dev-w5-1",
    deviceName: "w5-box",
    platform: "Darwin",
    extraWatchDirs: [],
    remoteExecKey: "test-exec-key",
    ...overrides,
  };
}

function makeStats(overrides: Partial<CollectStats> = {}): CollectStats {
  return {
    files: 10,
    queued: 0,
    urgent: 0,
    failing: 0,
    backoff_until: null,
    uploads: 5,
    bytes: 1024,
    conflicts: 0,
    reconciled: 0,
    resent: 0,
    last_upload_at: "2026-12-22T00:00:00.000Z",
    last_reconcile_at: null,
    last_error: null,
    last_error_at: null,
    started_at: "2026-12-22T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  delete process.env.MEMENTO_CODEX_BIN;
  resetClaudeQuotaCache();
  resetCodexRateLimits();
  resetAntigravityCliQuotaState();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

describe("codex_app.mjs process tree cleanup, EPIPE safety & startup RPC timeout", () => {
  it("never passes detached:true unconditionally on Windows and completes stdio RPC handshake across platforms", async () => {
    const src = readFileSync(CODEX_RUNNER, "utf8");
    const codeOnly = src.replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/detached\s*:\s*true\b/);
    expect(src).toContain('process.platform !== "win32"');
    expect(src).toContain("resolveWindowsNativeCodex");

    const dir = tempDir("memento-codex-handshake-");
    const fakeServerJs = join(dir, "fake-codex-server.cjs");
    writeFileSync(
      fakeServerJs,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th-win-ok" }, model: "gpt-6.3-astra" } });
    else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu-win-ok" } } });
      send({ method: "item/completed", params: { threadId: "th-win-ok", item: { id: "a1", type: "agentMessage", text: "handshake-ok" } } });
      send({ method: "turn/completed", params: { threadId: "th-win-ok", turn: { id: "tu-win-ok", status: "completed" } } });
    }
  }
});
`,
    );

    let bin: string;
    if (process.platform === "win32") {
      bin = join(dir, "codex.cmd");
      writeFileSync(bin, `@ECHO off\r\n"${process.execPath}" "%~dp0fake-codex-server.cjs" %*\r\n`);
    } else {
      bin = join(dir, "codex");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeServerJs}" "$@"\n`);
      chmodSync(bin, 0o755);
    }

    let stdout = "";
    let stderr = "";
    const code = await new Promise<number | null>((resolve) => {
      const proc = spawn(process.execPath, [CODEX_RUNNER, "--codex", bin, "--", "hello"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, MEMENTO_CODEX_RPC_TIMEOUT_MS: "8000" },
      });
      proc.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      proc.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      proc.on("exit", resolve);
    });

    expect(stderr).toBe("");
    expect(code).toBe(0);
    const events = stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { type?: string; thread_id?: string; item?: { text?: string } });
    expect(events.some((e) => e.type === "thread.started" && e.thread_id === "th-win-ok")).toBe(true);
    expect(events.some((e) => e.type === "item.completed" && e.item?.text === "handshake-ok")).toBe(true);
    expect(events.some((e) => e.type === "turn.completed")).toBe(true);

    // On Windows, also verify the fallback cmd.exe `viaShell` path (non-npm custom .cmd) completes RPC with detached:false
    if (process.platform === "win32") {
      const customCmd = join(dir, "custom-codex.cmd");
      writeFileSync(customCmd, `@ECHO off\r\nset _ENTRY=fake-codex-server.cjs\r\n"${process.execPath}" "%~dp0%_ENTRY%" %*\r\n`);
      let viaShellOut = "";
      let viaShellErr = "";
      const viaShellCode = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, [CODEX_RUNNER, "--codex", customCmd, "--", "hello-via-shell"], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, MEMENTO_CODEX_RPC_TIMEOUT_MS: "8000" },
        });
        proc.stdout.on("data", (c: Buffer) => {
          viaShellOut += c.toString("utf8");
        });
        proc.stderr.on("data", (c: Buffer) => {
          viaShellErr += c.toString("utf8");
        });
        proc.on("exit", resolve);
      });
      expect(viaShellErr).toBe("");
      expect(viaShellCode).toBe(0);
      expect(viaShellOut).toContain("handshake-ok");
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "times out hung startup RPC quickly and tears down the detached server process tree",
    async () => {
      const dir = tempDir("memento-codex-timeout-");
      const bin = join(dir, "codex");
      const childPidFile = join(dir, "child.pid");
      writeFileSync(
        bin,
        `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const sleeper = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sleeper.pid));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    // Answer initialize after child.pid is written, then hang on thread/start so timeout starts strictly after boot
    if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n");
  }
});
`,
      );
      chmodSync(bin, 0o755);

      const t0 = Date.now();
      let stderr = "";
      const code = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, [CODEX_RUNNER, "--codex", bin, "--", "hello"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MEMENTO_CODEX_RPC_TIMEOUT_MS: "1500" },
        });
        proc.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        proc.on("exit", resolve);
      });

      expect(code).not.toBe(0);
      expect(stderr).toMatch(/timed out/i);
      expect(Date.now() - t0).toBeLessThan(6_000);
      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(1);
      // Detached process group & grandchild sleeper were killed before exit
      expect(isGroupAlive(childPid)).toBe(false);
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "kills entire detached process tree on SIGTERM and ignores EPIPE during concurrent steer on early exit",
    async () => {
      const dir = tempDir("memento-codex-kill-");
      const bin = join(dir, "codex");
      const pgidFile = join(dir, "server.pid");
      const grandPidFile = join(dir, "grand.pid");
      writeFileSync(
        bin,
        `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.on("SIGTERM", () => {}); // intentionally ignore SIGTERM to verify SIGKILL escalation
const sleeper = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pgidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(sleeper.pid));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th-k" } } });
    else if (m.method === "turn/start") send({ id: m.id, result: { turn: { id: "tu-k" } } });
  }
});
`,
      );
      chmodSync(bin, 0o755);

      const proc = spawn(process.execPath, [CODEX_RUNNER, "--codex", bin, "--", "run"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await new Promise<void>((resolve) => {
        proc.stdout.on("data", (c: Buffer) => {
          if (c.toString("utf8").includes("thread.started")) resolve();
        });
      });
      proc.kill("SIGTERM");
      const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
      expect(code).toBe(130);

      const serverPid = Number(readFileSync(pgidFile, "utf8").trim());
      const grandPid = Number(readFileSync(grandPidFile, "utf8").trim());
      expect(isGroupAlive(serverPid)).toBe(false);
      let grandAlive = true;
      try {
        process.kill(grandPid, 0);
      } catch {
        grandAlive = false;
      }
      expect(grandAlive).toBe(false);

      // Early-exit EPIPE test: server exits right away while runner steers on stdin
      const earlyBin = join(dir, "codex-early");
      writeFileSync(earlyBin, `#!/usr/bin/env node\nprocess.exit(1);\n`);
      chmodSync(earlyBin, 0o755);
      let earlyStderr = "";
      const earlyCode = await new Promise<number | null>((resolve) => {
        const p = spawn(process.execPath, [CODEX_RUNNER, "--codex", earlyBin, "--", "hi"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        p.stderr.on("data", (c: Buffer) => {
          earlyStderr += c.toString("utf8");
        });
        p.stdin.write("steer line during exit\n");
        p.on("exit", resolve);
      });
      expect(earlyCode).not.toBe(0);
      expect(earlyStderr).not.toContain("ERR_STREAM_DESTROYED");
      expect(earlyStderr).not.toContain("Unhandled 'error' event");
    },
    15_000,
  );
});

describe("Idle HTTP heartbeat suppression, 304 conditional skip & injection dirty checks", () => {
  it("IngestClient.getJsonConditional exposes notModified=true on 304 and notModified=false on 200", async () => {
    let calls = 0;
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const inm = new Headers(init?.headers).get("If-None-Match");
      if (inm === '"v1"') return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ version: 1, block: "ok", targets: [] }), {
        status: 200,
        headers: { ETag: '"v1"' },
      });
    }) as typeof fetch;

    const client = new IngestClient(makeConfig(), () => {}, fakeFetch);
    const first = await client.fetchProfileInjectionConditional();
    expect(first.notModified).toBe(false);
    expect(first.data?.version).toBe(1);

    const second = await client.fetchProfileInjectionConditional();
    expect(second.notModified).toBe(true);
    expect(second.data?.version).toBe(1);
    expect(calls).toBe(2);
  });

  it("Daemon.maybeSendPeriodicHeartbeat skips idle HTTP heartbeats while WS is connected with remoteExecKey until stats change or 15m elapse", async () => {
    const daemon = new Daemon();
    let currentStats = makeStats();
    let wsConnected = true;
    const hbCalls: unknown[] = [];

    const internals = daemon as unknown as {
      config: CollectorConfig;
      online: boolean;
      ws: { connected: boolean };
      watcher: { stats: () => CollectStats };
      ingest: { sendHeartbeat: (c?: object) => Promise<string | undefined> };
    };
    internals.config = makeConfig({ remoteExecKey: "test-exec-key" });
    internals.online = true;
    internals.ws = {
      get connected() {
        return wsConnected;
      },
    };
    internals.watcher = { stats: () => currentStats };
    internals.ingest = {
      sendHeartbeat: async (c) => {
        hbCalls.push(c);
        return "test-exec-key";
      },
    };

    const t0 = 1_700_000_000_000;
    // First periodic tick sends initial collect stats
    expect(await daemon.maybeSendPeriodicHeartbeat(t0)).toBe(true);
    expect(hbCalls).toHaveLength(1);

    // 2m, 4m, 14m later with identical stats + WS online + execKey -> skipped
    expect(await daemon.maybeSendPeriodicHeartbeat(t0 + 2 * 60_000)).toBe(false);
    expect(await daemon.maybeSendPeriodicHeartbeat(t0 + 14 * 60_000)).toBe(false);
    expect(hbCalls).toHaveLength(1);

    // Collect stats changed -> sends immediately even within 15m
    currentStats = makeStats({ uploads: 6, bytes: 2048 });
    expect(await daemon.maybeSendPeriodicHeartbeat(t0 + 14 * 60_000 + 1000)).toBe(true);
    expect(hbCalls).toHaveLength(2);

    // 15m elapsed with unchanged stats -> sends periodic keepalive heartbeat
    expect(await daemon.maybeSendPeriodicHeartbeat(t0 + 30 * 60_000)).toBe(true);
    expect(hbCalls).toHaveLength(3);

    // WS disconnected -> falls back to 2m cadence immediately
    wsConnected = false;
    expect(await daemon.maybeSendPeriodicHeartbeat(t0 + 32 * 60_000)).toBe(true);
    expect(hbCalls).toHaveLength(4);
  });

  it("applyProfileInjection & applySkillInjection skip rewriting state and mind_snapshot files when unchanged", async () => {
    const dir = tempDir("memento-dirty-check-");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const claudeMd = join(dir, ".claude", "CLAUDE.md");
    const profileState = join(dir, "profile_inject.json");
    const mindSnap = join(dir, "mind_snapshot.json");
    const skillState = join(dir, "skill_inject.json");
    const block = "<!-- memento:begin v1 -->\n## 关于我\n- 规则\n<!-- memento:end -->\n";

    await applyProfileInjection({
      version: 1,
      block,
      targets: ["claude_code"],
      files: { claude_code: { toolHome: join(dir, ".claude"), file: claudeMd } },
      statePath: profileState,
      snapshotPath: mindSnap,
    });
    const past = new Date(Date.now() - 60_000);
    utimesSync(profileState, past, past);
    utimesSync(mindSnap, past, past);
    const prevProfileMtime = statSync(profileState).mtimeMs;
    const prevSnapMtime = statSync(mindSnap).mtimeMs;

    // Second identical pass must not touch either file on disk
    const res2 = await applyProfileInjection({
      version: 1,
      block,
      targets: ["claude_code"],
      files: { claude_code: { toolHome: join(dir, ".claude"), file: claudeMd } },
      statePath: profileState,
      snapshotPath: mindSnap,
    });
    expect(res2.claude_code).toBe("unchanged");
    expect(statSync(profileState).mtimeMs).toBe(prevProfileMtime);
    expect(statSync(mindSnap).mtimeMs).toBe(prevSnapMtime);

    // Skill injection dirty check
    const skillMd = "---\nname: demo-skill\ndescription: test\n---\n# demo\n";
    await applySkillInjection({
      skills: [{ slug: "demo-skill", version: 1, content: skillMd }],
      targets: ["claude"],
      dirs: { claude: { toolHomes: [join(dir, ".claude")], dir: join(dir, ".claude", "skills") } },
      statePath: skillState,
    });
    utimesSync(skillState, past, past);
    const prevSkillStateMtime = statSync(skillState).mtimeMs;

    const skRes2 = await applySkillInjection({
      skills: [{ slug: "demo-skill", version: 1, content: skillMd }],
      targets: ["claude"],
      dirs: { claude: { toolHomes: [join(dir, ".claude")], dir: join(dir, ".claude", "skills") } },
      statePath: skillState,
    });
    expect(skRes2["claude/demo-skill"]).toBe("unchanged");
    expect(statSync(skillState).mtimeMs).toBe(prevSkillStateMtime);
  });

  it("Daemon.syncProfileAndSkills skips local file reconciliation on 304 until 60m self-heal or 200 change", async () => {
    const daemon = new Daemon();
    let profileNotModified = false;
    let skillsNotModified = false;
    let ubpNotModified = false;
    let blueprintSwitchCalls = 0;
    let mcpSyncCalls = 0;

    const internals = daemon as unknown as {
      ingest: {
        fetchProfileInjectionConditional: () => Promise<{ data: Record<string, unknown> | null; notModified: boolean }>;
        fetchUserBlueprintConditional: () => Promise<{ data: { hash?: string; markdown?: string } | null; notModified: boolean }>;
        fetchSkillInjectionConditional: () => Promise<{ data: { skills?: unknown[]; targets?: string[] } | null; notModified: boolean }>;
        reportProfileInjection: () => Promise<void>;
        reportGuardStatus: () => Promise<void>;
        reportSkillInjection: () => Promise<void>;
      };
      applyBlueprintSwitch: () => Promise<void>;
      syncMcpRegistration: () => Promise<void>;
    };
    internals.ingest = {
      fetchProfileInjectionConditional: async () => ({
        data: { version: 1, block: null, targets: [], guards: { completion_evidence: [] } },
        notModified: profileNotModified,
      }),
      fetchUserBlueprintConditional: async () => ({
        data: { hash: "h1", markdown: "" },
        notModified: ubpNotModified,
      }),
      fetchSkillInjectionConditional: async () => ({
        data: { skills: [], targets: [] },
        notModified: skillsNotModified,
      }),
      reportProfileInjection: async () => {},
      reportGuardStatus: async () => {},
      reportSkillInjection: async () => {},
    };
    internals.applyBlueprintSwitch = async () => {
      blueprintSwitchCalls++;
    };
    internals.syncMcpRegistration = async () => {
      mcpSyncCalls++;
    };

    const t0 = 1_700_000_000_000;
    // 1) Initial sync runs full reconciliation
    await daemon.syncProfileAndSkills(t0);
    expect(blueprintSwitchCalls).toBe(1);
    expect(mcpSyncCalls).toBe(1);

    // 2) 5m later with 304 notModified -> skips full reconciliation
    profileNotModified = true;
    skillsNotModified = true;
    ubpNotModified = true;
    await daemon.syncProfileAndSkills(t0 + 5 * 60_000);
    expect(blueprintSwitchCalls).toBe(1);
    expect(mcpSyncCalls).toBe(1);

    // 3) 60m later even on 304 -> runs gentle self-heal reconciliation
    await daemon.syncProfileAndSkills(t0 + 60 * 60_000);
    expect(blueprintSwitchCalls).toBe(2);
    expect(mcpSyncCalls).toBe(2);

    // 4) 200 (!notModified) -> reconciles immediately
    profileNotModified = false;
    await daemon.syncProfileAndSkills(t0 + 65 * 60_000);
    expect(blueprintSwitchCalls).toBe(3);
    expect(mcpSyncCalls).toBe(3);
  });

  it("Daemon caches blueprint file (mtimeMs, size) so unchanged CODE_BLUEPRINT.md is skipped on subsequent passes", async () => {
    const repo = tempDir("memento-bp-stat-");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "1234567890abcdef1234567890abcdef12345678\n", "utf8");
    const bpPath = join(repo, "CODE_BLUEPRINT.md");
    // Hand-written blueprint (without generated footer) so ensureProjectBlueprint treats it as ready without spawning generator
    writeFileSync(bpPath, "# Hand-written Blueprint\n\n## 0. Summary\n- ok\n", "utf8");
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
    utimesSync(bpPath, pinned, pinned);

    let uploads = 0;
    const daemon = new Daemon();
    const internals = daemon as unknown as {
      ingest: {
        ingestDocument: () => Promise<{ ok: boolean }>;
        fetchUserBlueprint: () => Promise<{ markdown?: string } | null>;
        reportBlueprintStatus: () => Promise<boolean>;
      };
      lastRepoDiscoveryAt: number;
      cachedLocalGitRepos: Array<{ name: string; path: string }>;
      blueprintFileStats: Map<string, { mtimeMs: number; size: number; hash: string }>;
      ensureDiscoveredBlueprints: (tools: Record<string, unknown>, profileBlock?: string | null, force?: boolean) => Promise<boolean>;
    };
    internals.ingest = {
      ingestDocument: async () => {
        uploads++;
        return { ok: true };
      },
      fetchUserBlueprint: async () => null,
      reportBlueprintStatus: async () => true,
    };
    // Pre-populate repo discovery cache to keep test isolated from host filesystem
    internals.lastRepoDiscoveryAt = Date.now();
    internals.cachedLocalGitRepos = [{ name: "demo-repo", path: repo }];

    expect(await internals.ensureDiscoveredBlueprints({}, null, false)).toBe(true);
    expect(uploads).toBe(1);
    expect(internals.blueprintFileStats.has(bpPath)).toBe(true);

    // Overwrite with identical byte length & restored mtime -> stat cache hit skips readFile/hash/upload
    writeFileSync(bpPath, "# Hand-written Blueprint\n\n## 0. Summary\n- NO\n", "utf8");
    utimesSync(bpPath, pinned, pinned);
    expect(await internals.ensureDiscoveredBlueprints({}, null, false)).toBe(false);
    expect(uploads).toBe(1);

    // Real modification (different size + mtime) invalidates stat cache and uploads
    writeFileSync(bpPath, "# Hand-written Blueprint\n\n## 0. Summary\n- updated content!\n", "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(bpPath, future, future);
    expect(await internals.ensureDiscoveredBlueprints({}, null, false)).toBe(true);
    expect(uploads).toBe(2);
  });
});

describe("Stream chunk WS batching & Quotas probe optimizations", () => {
  it("TaskRunner.enqueueChunk coalesces rapid chunks per (taskId, stream), flushes on 16KB / 40ms / emitEvent / cancel", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const runner = new TaskRunner((m) => sent.push(m));
    try {
      // Rapid stdout chunks coalesce into one frame after 40ms
      runner.enqueueChunk("t-batch", "stdout", "hel");
      runner.enqueueChunk("t-batch", "stdout", "lo ");
      runner.enqueueChunk("t-batch", "stdout", "world");
      expect(sent).toHaveLength(0);

      await new Promise((r) => setTimeout(r, 65));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: "task_chunk", task_id: "t-batch", stream: "stdout", text: "hello world", seq: 1 });

      // Exceeding 16KB flushes immediately without waiting 40ms
      runner.enqueueChunk("t-batch", "stdout", "A".repeat(17_000));
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ type: "task_chunk", stream: "stdout", seq: 2 });

      // emitEvent flushes pending chunks BEFORE emitting agent_event
      runner.enqueueChunk("t-batch", "stdout", "before-event");
      expect(sent).toHaveLength(2);
      runner.emitEvent("t-batch", { kind: "tool", id: "tool-1", name: "Read", status: "running" });
      expect(sent).toHaveLength(4);
      expect(sent[2]).toMatchObject({ type: "task_chunk", text: "before-event", seq: 3 });
      expect(sent[3]).toMatchObject({ type: "agent_event" });

      // cancel flushes pending chunks into logBuffer (visible in cancelled task_finished.stdout) and sends nothing after
      runner.enqueueChunk("t-batch", "stdout", "-final-tail");
      runner.cancel("t-batch");
      const finished = sent.find((m) => m.type === "task_finished");
      expect(finished).toMatchObject({ status: "cancelled" });
      expect(String(finished?.stdout)).toContain("-final-tail");
      const countAfterCancel = sent.length;
      await new Promise((r) => setTimeout(r, 65));
      expect(sent).toHaveLength(countAfterCancel);
    } finally {
      runner.dispose();
    }
  });

  it("probeClaudeCodeQuota checks 60s recent cache before keychain, caches accessToken until 60s before expiry, and honors force:true", async () => {
    const home = tempDir("memento-claude-opt-");
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "acct-1", emailAddress: "dev@example.com" } }),
      "utf8",
    );

    let credReads = 0;
    let apiCalls = 0;
    const readCredentials = async () => {
      credReads++;
      return {
        claudeAiOauth: {
          accessToken: "test-claude-access-token",
          subscriptionType: "max",
          expiresAt: Date.now() + 3_600_000,
        },
      };
    };
    const fetchLiveUsage = async () => {
      apiCalls++;
      return {
        five_hour: { utilization: 10 + apiCalls * 5, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
        seven_day: { utilization: 20, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      };
    };

    resetClaudeQuotaCache();
    // 1) Cold probe reads credentials once and hits API once
    const q1 = await probeClaudeCodeQuota(home, { deps: { readCredentials, fetchLiveUsage } });
    expect(q1.available).toBe(true);
    expect(credReads).toBe(1);
    expect(apiCalls).toBe(1);

    // 2) Within 60s -> hits recent usage cache BEFORE getClaudeLogin (0 extra credReads, 0 extra apiCalls)
    const q2 = await probeClaudeCodeQuota(home, { deps: { readCredentials, fetchLiveUsage } });
    expect(q2.remaining_percent).toBe(q1.remaining_percent);
    expect(credReads).toBe(1);
    expect(apiCalls).toBe(1);

    // 3) force=true -> bypasses 60s usage cache and re-reads credentials immediately
    const q3 = await probeClaudeCodeQuota(home, { force: true, deps: { readCredentials, fetchLiveUsage } });
    expect(apiCalls).toBe(2);
    expect(credReads).toBe(2);
    expect(q3.details?.five_hour_utilization).toBe(20);

    // 4) Expire 60s usage cache on disk + advance clock past 60s: in-memory accessToken cache
    //    must STILL avoid re-reading keychain credentials while refreshing live usage!
    vi.useFakeTimers({ now: Date.now() + 120_000 });
    try {
      const q4 = await probeClaudeCodeQuota(home, { deps: { readCredentials, fetchLiveUsage } });
      expect(q4.available).toBe(true);
      expect(apiCalls).toBe(3);
      expect(credReads).toBe(2); // Still 2! Token served from memory cache without keychain read
    } finally {
      vi.useRealTimers();
    }
  });

  it("readCodexRateLimits caches for 15 minutes when !force, probes fresh on force:true, and invalidates via invalidateCodexRateLimitsCache", async () => {
    const dir = tempDir("memento-codex-ttl-");
    const countFile = join(dir, "spawns.txt");
    const script = join(dir, "fake-codex.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fake" } }) + "\\n");
    if (m.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 15 } } } }) + "\\n");
  }
});
`,
      "utf8",
    );
    const bin = process.platform === "win32" ? join(dir, "codex.cmd") : join(dir, "codex");
    if (process.platform === "win32") {
      writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
    } else {
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
      chmodSync(bin, 0o755);
    }
    process.env.MEMENTO_CODEX_BIN = bin;
    resetCodexRateLimits();

    const t0 = 1_700_000_000_000;
    expect((await readCodexRateLimits(5000, t0))?.rateLimits?.primary?.usedPercent).toBe(15);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 10 minutes later (< 15m TTL) -> still cached, zero respawns
    expect((await readCodexRateLimits(5000, t0 + 10 * 60_000))?.rateLimits?.primary?.usedPercent).toBe(15);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // force:true -> spawns fresh immediately
    expect((await readCodexRateLimits(5000, t0 + 10 * 60_000, { force: true }))?.rateLimits?.primary?.usedPercent).toBe(15);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

    // invalidateCodexRateLimitsCache -> next non-force call spawns fresh
    invalidateCodexRateLimitsCache();
    expect((await readCodexRateLimits(5000, t0 + 10 * 60_000 + 1000))?.rateLimits?.primary?.usedPercent).toBe(15);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(3);
  }, 20_000);

  it("probeAntigravityCliQuota caches loadCodeAssist & fetchAvailableModels for 15 minutes when !force and refreshes on force:true", async () => {
    const home = tempDir("memento-agy-cc-cache-");
    resetAntigravityCliQuotaState();
    const calls: string[] = [];
    const deps = {
      readAccessToken: async () => ({
        token: "test-agy-access-token",
        email: "dev@example.com",
        models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
      }),
      fetchCloudcode: async (method: string) => {
        calls.push(method);
        if (method === "loadCodeAssist") return { paidTier: { id: "pro", name: "Google AI Pro" } };
        if (method === "fetchAvailableModels") return { defaultAgentModelId: "gemini-4-neon-high", models: {} };
        if (method === "retrieveUserQuota") return { buckets: [{ modelId: "gemini-4-neon-high", remainingFraction: 0.9 }] };
        return undefined;
      },
      readUsage: async () => ({
        groups: [
          {
            displayName: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon",
            buckets: [{ window: "5h", remainingFraction: 0.9, resetTime: "2099-01-01T00:00:00Z" }],
          },
        ],
      }),
      readModels: async () => [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
    };

    const r1 = await probeAntigravityCliQuota(home, { deps });
    expect(r1?.available).toBe(true);
    expect(calls.filter((m) => m === "loadCodeAssist")).toHaveLength(1);
    expect(calls.filter((m) => m === "fetchAvailableModels")).toHaveLength(1);

    // Second non-force call hits 15m cache for loadCodeAssist & fetchAvailableModels
    const r2 = await probeAntigravityCliQuota(home, { deps });
    expect(r2?.available).toBe(true);
    expect(calls.filter((m) => m === "loadCodeAssist")).toHaveLength(1);
    expect(calls.filter((m) => m === "fetchAvailableModels")).toHaveLength(1);
    expect(calls.filter((m) => m === "retrieveUserQuota")).toHaveLength(2);

    // force:true bypasses cache and re-fetches both
    await probeAntigravityCliQuota(home, { force: true, deps });
    expect(calls.filter((m) => m === "loadCodeAssist")).toHaveLength(2);
    expect(calls.filter((m) => m === "fetchAvailableModels")).toHaveLength(2);
  });
});

describe("Long-task & sync edge-case hardening", () => {
  it("acp_runner re-arms PROMPT_RPC_TIMEOUT_MS while waiting on user approval and forwards agent stderr cleanly", async () => {
    const dir = tempDir("memento-acp-wait-");
    const stderrAgent = join(dir, "stderr-acp.mjs");
    // Wrap fake-acp-agent so it also emits a stderr progress line during turn
    writeFileSync(
      stderrAgent,
      `process.stderr.write("tool-progress-stderr\\n");\nawait import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)});\n`,
      "utf8",
    );

    const proc = spawn(
      process.execPath,
      [ACP_RUNNER, "--cmd", process.execPath, "--arg", stderrAgent, "-C", dir, "--permission", "supervised", "--label", "Fake", "--", "跑测试"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, MEMENTO_ACP_PROMPT_TIMEOUT_MS: "250" },
      },
    );

    const events: Record<string, unknown>[] = [];
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    createInterface({ input: proc.stdout }).on("line", (line) => {
      const ev = (JSON.parse(line) as { event: Record<string, unknown> }).event;
      events.push(ev);
      if (ev.kind === "question" && ev.status === "waiting") {
        // Deliberately wait 550ms (> 250ms PROMPT_RPC_TIMEOUT_MS) before answering approval card!
        setTimeout(() => {
          proc.stdin.write(`${JSON.stringify({ type: "memento_answer", question_id: ev.id, answer: "允许" })}\n`);
        }, 550);
      }
    });

    const code = await new Promise<number | null>((resolve) => proc.on("exit", resolve));
    expect(code).toBe(0);
    expect(stderr).toContain("tool-progress-stderr");
    expect(events).toContainEqual({ kind: "tool", id: "t1", status: "done", output: "12 passed" });
    expect(events.some((e) => e.kind === "error")).toBe(false);
  }, 15_000);

  it("NativeTitleSyncer retries failed syncSessionTitles on next syncIfChanged and serializes concurrent sync() calls", async () => {
    const home = tempDir("memento-titles-retry-");
    mkdirSync(join(home, ".codex"), { recursive: true });
    const indexPath = join(home, ".codex", "session_index.jsonl");
    writeFileSync(indexPath, `${JSON.stringify({ id: "cx-1", thread_name: "初始标题" })}\n`, "utf8");

    let failNext = true;
    let activeUploads = 0;
    let maxConcurrentUploads = 0;
    const uploadedTitles: string[] = [];

    const fakeIngest = {
      syncSessionTitles: async (items: { tool: string; session_id: string; title: string }[]) => {
        activeUploads++;
        maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads);
        await new Promise((r) => setTimeout(r, 30));
        activeUploads--;
        if (failNext) return false;
        for (const it of items) uploadedTitles.push(it.title);
        return true;
      },
    } as unknown as IngestClient;

    const syncer = new NativeTitleSyncer(home, fakeIngest, () => false);
    // Initial baseline load (seeds without pushing)
    expect(await syncer.sync()).toBe(0);

    // Rename title on disk
    writeFileSync(indexPath, `${JSON.stringify({ id: "cx-1", thread_name: "更新后的标题" })}\n`, "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(indexPath, future, future);

    // Fire 3 concurrent sync() calls while backend fails -> serialized (maxConcurrent=1), returns 0, lastSig NOT updated
    const [r1, r2, r3] = await Promise.all([syncer.sync(), syncer.sync(), syncer.sync()]);
    expect([r1, r2, r3]).toEqual([0, 0, 0]);
    expect(maxConcurrentUploads).toBe(1);
    expect(uploadedTitles).toEqual([]);

    // Backend recovers -> syncIfChanged() detects stale lastSig and retries automatically!
    failNext = false;
    syncer.syncIfChanged();
    await vi.waitFor(() => expect(uploadedTitles).toEqual(["更新后的标题"]), { timeout: 2_000 });

    await syncer.dispose();
  });

  it("TaskRunner cancels promptly during pre-run workspace preparation via task-level AbortController", async () => {
    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((m) => sent.push(m));
    let relayStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      relayStarted = r;
    });

    // Simulate a stalled cross-device workspace export relay that would otherwise hang 180s
    runner.relay = () => {
      relayStarted();
      return new Promise(() => {});
    };

    const t0 = Date.now();
    const execPromise = runner.execute({
      id: "task-cancel-prep",
      action: "agent",
      timeoutSeconds: 60,
      payload: {
        binary: "claude",
        prompt: "hi",
        workspace: { source_device_id: "src-1", source_path: "/repo/demo", source_name: "Mac" },
      },
    });

    await startedPromise;
    runner.cancel("task-cancel-prep");
    await execPromise;

    expect(Date.now() - t0).toBeLessThan(2_000);
    const finished = sent.filter((m) => m.type === "task_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ task_id: "task-cancel-prep", status: "cancelled" });
    runner.dispose();
  });

  it("TaskRunner cancels promptly during pre-run cross-device session fetch", async () => {
    const dir = tempDir("memento-cancel-sess-");
    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((m) => sent.push(m));
    let sessionRelayStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      sessionRelayStarted = r;
    });

    // Simulate a stalled cross-device session fetch relay (fetchCodexSession -> relay("session", ...))
    runner.relay = (op) => {
      if (op === "session") sessionRelayStarted();
      return new Promise(() => {});
    };

    // Fake codex binary so resolveAgentExecutable succeeds and reaches fetchCodexSession
    const fakeCodex = process.platform === "win32" ? join(dir, "codex.cmd") : join(dir, "codex");
    if (process.platform === "win32") {
      writeFileSync(fakeCodex, "@echo off\r\necho should-not-run\r\n", "utf8");
    } else {
      writeFileSync(fakeCodex, "#!/bin/sh\necho should-not-run\n", "utf8");
      chmodSync(fakeCodex, 0o755);
    }
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${prevPath ?? ""}`;
    resetExecutionEnvironmentCache();
    try {
      const t0 = Date.now();
      const execPromise = runner.execute({
        id: "task-cancel-session",
        action: "agent",
        timeoutSeconds: 60,
        payload: {
          binary: "codex",
          prompt: "continue",
          cwd: dir,
          session_id: "11111111-2222-3333-4444-555555555555",
          session_home: "remote-device-1",
        },
      });

      await startedPromise;
      runner.cancel("task-cancel-session");
      await execPromise;

      expect(Date.now() - t0).toBeLessThan(2_000);
      const finished = sent.filter((m) => m.type === "task_finished");
      expect(finished).toHaveLength(1);
      expect(finished[0]).toMatchObject({ task_id: "task-cancel-session", status: "cancelled" });
    } finally {
      process.env.PATH = prevPath;
      resetExecutionEnvironmentCache();
      runner.dispose();
    }
  });
});
