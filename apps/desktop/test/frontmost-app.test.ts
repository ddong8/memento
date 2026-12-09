import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
  ACTIVE_APP_SAMPLE_MS,
  ACTIVE_APP_SAMPLE_SEC,
  encodePowerShellCommand,
  WINDOWS_FRONTMOST_PS_SCRIPT,
  WindowsFrontmostAppWatcher,
} from "../src/frontmost-app";

class FakePowerShellProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  written: string[] = [];

  constructor(private readonly respond: (cmd: string, proc: FakePowerShellProcess) => void) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.written.push(text);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) this.respond(trimmed, this);
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", 0));
    return true;
  }
}

describe("frontmost-app watcher (Windows persistent PowerShell)", () => {
  it("uses 15s sampling interval and avoids read-only $pid variable in PowerShell script", () => {
    expect(ACTIVE_APP_SAMPLE_MS).toBe(15_000);
    expect(ACTIVE_APP_SAMPLE_SEC).toBe(15);
    expect(WINDOWS_FRONTMOST_PS_SCRIPT).toContain("$fgPid");
    expect(WINDOWS_FRONTMOST_PS_SCRIPT).not.toMatch(/\$pid\s*=/i);
    const decoded = Buffer.from(encodePowerShellCommand(WINDOWS_FRONTMOST_PS_SCRIPT), "base64").toString("utf16le");
    expect(decoded).toBe(WINDOWS_FRONTMOST_PS_SCRIPT);
  });

  it("spawns a single hidden PowerShell worker and reuses it across many queries", async () => {
    const responses = ["Code", "chrome", "Antigravity"];
    let idx = 0;
    const spawned: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions; proc: FakePowerShellProcess }> = [];

    const spawnFn = vi.fn((cmd: string, args: readonly string[], opts?: SpawnOptions) => {
      const proc = new FakePowerShellProcess((line, p) => {
        if (line === "Q") {
          p.stdout.write(`APP:${responses[idx++] ?? ""}\n`);
        } else if (line === "EXIT") {
          p.emit("exit", 0);
        }
      });
      spawned.push({ cmd, args, opts, proc });
      queueMicrotask(() => proc.stdout.write("READY\n"));
      return proc as unknown as ChildProcess;
    });

    const watcher = new WindowsFrontmostAppWatcher({
      spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      queryTimeoutMs: 500,
      readyTimeoutMs: 500,
    });

    expect(await watcher.query()).toBe("Code");
    expect(await watcher.query()).toBe("chrome");
    expect(await watcher.query()).toBe("Antigravity");

    // Must spawn only ONCE across all 3 queries
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawned[0]!.cmd).toBe("powershell.exe");
    expect(spawned[0]!.args).toContain("-EncodedCommand");
    expect(spawned[0]!.opts?.windowsHide).toBe(true);

    watcher.dispose();
    expect(spawned[0]!.proc.written.join("")).toContain("EXIT");
  });

  it("applies restart cooldown after unexpected worker crash and recovers once cooldown elapses", async () => {
    let now = 10_000;
    let spawnCount = 0;
    let activeProc: FakePowerShellProcess | null = null;

    const spawnFn = vi.fn(() => {
      spawnCount += 1;
      const proc = new FakePowerShellProcess((line, p) => {
        if (line === "Q") p.stdout.write(`APP:Worker${spawnCount}\n`);
      });
      activeProc = proc;
      queueMicrotask(() => proc.stdout.write("READY\n"));
      return proc as unknown as ChildProcess;
    });

    const watcher = new WindowsFrontmostAppWatcher({
      spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      now: () => now,
      restartCooldownMs: 30_000,
      queryTimeoutMs: 500,
      readyTimeoutMs: 500,
    });

    expect(await watcher.query()).toBe("Worker1");
    // Simulate unexpected crash
    activeProc!.emit("exit", 1);

    // During cooldown window, query returns null without respawning
    now += 5_000;
    expect(await watcher.query()).toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);

    // Once cooldown expires, watcher respawns cleanly
    now += 30_000;
    expect(await watcher.query()).toBe("Worker2");
    expect(spawnFn).toHaveBeenCalledTimes(2);

    watcher.dispose();
  });
});
