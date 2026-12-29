import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";

import { detectStandaloneAgyQuotaBanner, stripAgyQuotaBannerPrefix } from "../src/agy-acp-runner/helpers.js";
import {
  IdleCompactor,
  isSafeClaudeExecutablePath,
  isSafeClaudeModelName,
  isSafeClaudeSessionId,
  type IdleCompactJob,
} from "../src/claude-cache.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity standalone quota banner detection & linear ReDoS protection", () => {
  it("detects valid single-line and multi-line Antigravity quota banners", () => {
    expect(
      detectStandaloneAgyQuotaBanner(
        "⚠️ 5-hour third-party usage limit reached. Please try again later. Resets in 1h59m13s.",
      ),
    ).toBe("5-hour third-party usage limit reached. Please try again later. Resets in 1h59m13s.");

    expect(
      detectStandaloneAgyQuotaBanner("❌ RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
    ).toBe("RESOURCE_EXHAUSTED (code 429): Individual quota reached");

    expect(detectStandaloneAgyQuotaBanner("warning: quota exhausted")).toBe("quota exhausted");

    expect(
      detectStandaloneAgyQuotaBanner("ERROR: ⚠️ 5-hour third-party usage limit reached.\nResets in 2h"),
    ).toBe("5-hour third-party usage limit reached. Resets in 2h");

    expect(
      detectStandaloneAgyQuotaBanner(
        "⚠ Weekly third-party usage limit reached.\nPlease try again later.\nResets in 3d4h.",
      ),
    ).toBe("Weekly third-party usage limit reached. Please try again later. Resets in 3d4h.");

    expect(detectStandaloneAgyQuotaBanner("third-party usage limit reached")).toBe(
      "third-party usage limit reached",
    );
  });

  it("rejects non-quota text, 503 capacity errors, normal prose, and excess lines", () => {
    expect(detectStandaloneAgyQuotaBanner("")).toBeUndefined();
    expect(detectStandaloneAgyQuotaBanner("   \n  ")).toBeUndefined();
    expect(detectStandaloneAgyQuotaBanner("⚠️❌ error: warning:")).toBeUndefined();
    expect(
      detectStandaloneAgyQuotaBanner("RESOURCE_EXHAUSTED (code 503): No capacity available"),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyQuotaBanner(
        "I updated detectStandaloneAgyQuotaBanner for 5-hour third-party usage limit reached.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyQuotaBanner(
        "5-hour third-party usage limit reached.\nHere is how we handle it in code.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyQuotaBanner(
        "5-hour third-party usage limit reached.\nResets in 2h\nPlease try again later.\nUpgrade your plan.",
      ),
    ).toBeUndefined();
    expect(
      detectStandaloneAgyQuotaBanner('5-hour "quoted" usage limit reached'),
    ).toBeUndefined();
  });

  it("handles pathological ReDoS inputs in linear time (< 25ms)", () => {
    const cases: Array<{ label: string; input: string; expectedStripped: string }> = [
      { label: "cross + 5000 warning emojis", input: `❌${"⚠️".repeat(5000)}`, expectedStripped: "" },
      { label: "10000 warning emojis", input: "⚠️".repeat(10_000), expectedStripped: "" },
      {
        label: "cross + 200 warning emojis within 500-char cap",
        input: `❌${"⚠️".repeat(200)}!`,
        expectedStripped: "!",
      },
      {
        label: "5000 warning emojis followed by real banner",
        input: `❌${"⚠️".repeat(5000)} warning: error: quota exhausted`,
        expectedStripped: "quota exhausted",
      },
      {
        label: "400 spaces after 5-hour without match",
        input: `5-hour${" ".repeat(400)}!`,
        expectedStripped: `5-hour${" ".repeat(400)}!`,
      },
    ];

    for (const c of cases) {
      const t0 = performance.now();
      const detected = detectStandaloneAgyQuotaBanner(c.input);
      const stripped = stripAgyQuotaBannerPrefix(c.input);
      const elapsedMs = performance.now() - t0;

      expect(detected, c.label).toBeUndefined();
      expect(stripped, c.label).toBe(c.expectedStripped);
      expect(elapsedMs, `${c.label} took ${elapsedMs.toFixed(2)}ms`).toBeLessThan(25);
    }
  });
});

describe("Claude cache CLI argument validators and IdleCompactor spawn hardening", () => {
  it("isSafeClaudeSessionId accepts real Claude session IDs and rejects injection/traversal payloads", () => {
    const valid = [
      "550e8400-e29b-41d4-a716-446655440000",
      "s1",
      "sess_2026.12.29-abc",
      "A".repeat(128),
    ];
    for (const id of valid) {
      expect(isSafeClaudeSessionId(id), `expected valid: ${id}`).toBe(true);
    }

    const invalid = [
      "",
      "-c",
      "--dangerously-eval",
      "--model",
      "abc;rm -rf /",
      "abc&&whoami",
      "abc|cat /etc/passwd",
      "$(whoami)",
      "a`id`",
      "../etc/passwd",
      "..",
      "a/b",
      "a\\b",
      "abc def",
      " abc",
      "abc\ndef",
      "abc\r",
      "abc\0",
      "abc\tdef",
      "A".repeat(129),
    ];
    for (const id of invalid) {
      expect(isSafeClaudeSessionId(id), `expected invalid: ${JSON.stringify(id)}`).toBe(false);
    }
  });

  it("isSafeClaudeModelName accepts real Claude model IDs and rejects flag/shell/control injection", () => {
    const valid = [
      "claude-opus-4-6",
      "anthropic/claude-sonnet-4-6",
      "claude-3.5-sonnet@20241022",
      "us.anthropic.claude-opus-4-6-v1:0",
      "M".repeat(128),
    ];
    for (const model of valid) {
      expect(isSafeClaudeModelName(model), `expected valid: ${model}`).toBe(true);
    }

    const invalid = [
      "",
      "-c",
      "--dangerously-eval",
      "--dangerously-skip-permissions",
      "abc;rm -rf /",
      "claude-opus-4-6&calc",
      "claude-opus-4-6|sh",
      "claude-opus-4-6$(id)",
      "claude opus 4.6",
      " claude-opus-4-6",
      "claude-opus-4-6\n",
      "claude-opus-4-6\r",
      "claude-opus-4-6\0",
      ".claude",
      "/claude-opus-4-6",
      "M".repeat(129),
    ];
    for (const model of invalid) {
      expect(isSafeClaudeModelName(model), `expected invalid: ${JSON.stringify(model)}`).toBe(false);
    }
  });

  it("isSafeClaudeExecutablePath accepts legitimate paths and rejects empty, control chars, and unsafe Windows batch paths", () => {
    expect(isSafeClaudeExecutablePath("/opt/homebrew/bin/claude")).toBe(true);
    expect(isSafeClaudeExecutablePath("C:\\Program Files (x86)\\Claude\\claude.exe")).toBe(true);
    expect(isSafeClaudeExecutablePath("C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd")).toBe(true);

    expect(isSafeClaudeExecutablePath("")).toBe(false);
    expect(isSafeClaudeExecutablePath("   ")).toBe(false);
    expect(isSafeClaudeExecutablePath("/usr/bin/claude\0")).toBe(false);
    expect(isSafeClaudeExecutablePath("/usr/bin/claude\nrm -rf /")).toBe(false);
    expect(isSafeClaudeExecutablePath("/usr/bin/claude\r")).toBe(false);
    expect(isSafeClaudeExecutablePath("C:\\Users\\a&calc\\claude.cmd")).toBe(false);
    expect(isSafeClaudeExecutablePath("C:\\Users\\a|whoami\\claude.bat")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "IdleCompactor.schedule() and fire() reject unsafe sessionId, model, or exe without spawning",
    async () => {
      const dir = makeTempDir("claude-cache-hardening-");
      const home = join(dir, "home");
      mkdirSync(home, { recursive: true });
      const markerFile = join(dir, "spawned.marker");
      const canaryExe = join(dir, "fake-claude");
      writeFileSync(canaryExe, `#!/bin/sh\necho spawned > "${markerFile}"\n`);
      chmodSync(canaryExe, 0o755);

      const sessionFile = join(dir, "session.jsonl");
      writeFileSync(sessionFile, '{"type":"assistant"}\n');
      const mtime = statSync(sessionFile).mtimeMs;

      const logs: string[] = [];
      const compactor = new IdleCompactor((m) => logs.push(m), {
        afterMs: 10,
        home,
        findSession: async () => sessionFile,
      });

      const baseJob: IdleCompactJob = {
        sessionId: "550e8400-e29b-41d4-a716-446655440000",
        cwd: dir,
        exe: canaryExe,
        model: "claude-opus-4-6",
        env: { PATH: process.env.PATH ?? "" },
        contextTokens: 300_000,
      };

      const unsafeJobs: IdleCompactJob[] = [
        { ...baseJob, sessionId: "--dangerously-eval" },
        { ...baseJob, sessionId: "abc;rm -rf /" },
        { ...baseJob, model: "--eval" },
        { ...baseJob, model: "claude-opus-4-6;whoami" },
        { ...baseJob, exe: `${canaryExe}\nrm -rf /` },
        { ...baseJob, exe: "" },
      ];

      for (const job of unsafeJobs) {
        await compactor.schedule(job);
      }

      // Also exercise fire() directly to verify defense-in-depth independent of schedule()
      const fire = (
        compactor as unknown as {
          fire: (job: IdleCompactJob, file: string, mtime: number) => Promise<void>;
        }
      ).fire.bind(compactor);

      for (const job of unsafeJobs) {
        await fire(job, sessionFile, mtime);
      }

      await new Promise((r) => setTimeout(r, 80));
      expect(existsSync(markerFile)).toBe(false);
      expect(logs.length).toBe(unsafeJobs.length * 2);
      expect(logs.every((l) => l.includes("skipped"))).toBe(true);
      compactor.dispose();
    },
  );
});
