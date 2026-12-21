import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
  ACTIVE_APP_SAMPLE_MS,
  ACTIVE_APP_SAMPLE_SEC,
  encodePowerShellCommand,
  FRONTMOST_UNAVAILABLE_BACKOFF_MS,
  getFrontmostAppName,
  parseMacLsappinfoOutput,
  parseXpropActiveWindowId,
  parseXpropWmClass,
  resetFrontmostAppProbeStateForTests,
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
    expect(ACTIVE_APP_SAMPLE_MS).toBe(30_000);
    expect(ACTIVE_APP_SAMPLE_SEC).toBe(30);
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

  it("uses lightweight lsappinfo on macOS (zero osascript/System Events) and applies 5m backoff on Linux Wayland/missing tools", async () => {
    resetFrontmostAppProbeStateForTests();
    let now = 1_000_000;

    // 1) macOS lsappinfo front + info parsing without osascript
    expect(parseMacLsappinfoOutput('"LSDisplayName"="终端"\n"CFBundleIdentifier"="com.apple.Terminal"\n')).toEqual({
      name: "终端",
      bundleId: "com.apple.Terminal",
    });
    expect(parseMacLsappinfoOutput('"LSDisplayName"="universalaccessd"\n"CFBundleIdentifier"=[ NULL ]\n')).toEqual({
      name: "universalaccessd",
      bundleId: "",
    });

    const macCalls: Array<{ file: string; args: readonly string[] }> = [];
    const macExec = vi.fn(async (file: string, args: readonly string[]) => {
      macCalls.push({ file, args });
      if (file === "lsappinfo" && args[0] === "front") {
        return { stdout: "ASN:0x0-0x14014:\n" };
      }
      if (file === "lsappinfo" && args[0] === "info") {
        return { stdout: '"LSDisplayName"="Code"\n"CFBundleIdentifier"="com.microsoft.VSCode"\n' };
      }
      throw new Error(`unexpected command ${file}`);
    });

    expect(await getFrontmostAppName("darwin", { execFileFn: macExec, now: () => now })).toBe("VS Code");
    expect(macCalls.every((c) => c.file === "lsappinfo")).toBe(true);
    expect(macCalls.some((c) => c.file === "osascript")).toBe(false);

    // macOS loginwindow filters out to null
    macExec.mockImplementationOnce(async () => ({ stdout: "ASN:0x0-0x3003:\n" })).mockImplementationOnce(async () => ({
      stdout: '"LSDisplayName"="loginwindow"\n"CFBundleIdentifier"="com.apple.loginwindow"\n',
    }));
    expect(await getFrontmostAppName("darwin", { execFileFn: macExec, now: () => now })).toBeNull();

    // macOS lsappinfo unavailable -> caches failure backoff for 5 minutes (zero retries during backoff)
    const failingMacExec = vi.fn(async () => {
      throw Object.assign(new Error("spawn lsappinfo ENOENT"), { code: "ENOENT" });
    });
    expect(await getFrontmostAppName("darwin", { execFileFn: failingMacExec, now: () => now })).toBeNull();
    expect(failingMacExec).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await getFrontmostAppName("darwin", { execFileFn: failingMacExec, now: () => now })).toBeNull();
    expect(failingMacExec).toHaveBeenCalledTimes(1);
    now += FRONTMOST_UNAVAILABLE_BACKOFF_MS;
    expect(await getFrontmostAppName("darwin", { execFileFn: failingMacExec, now: () => now })).toBeNull();
    expect(failingMacExec).toHaveBeenCalledTimes(2);

    // 2) Linux pure Wayland (WAYLAND_DISPLAY without DISPLAY): spawns ZERO child processes
    resetFrontmostAppProbeStateForTests();
    const waylandExec = vi.fn(async () => ({ stdout: "" }));
    expect(
      await getFrontmostAppName("linux", {
        execFileFn: waylandExec,
        now: () => now,
        env: { WAYLAND_DISPLAY: "wayland-0" },
      }),
    ).toBeNull();
    expect(waylandExec).not.toHaveBeenCalled();

    // 3) Linux X11 direct xprop (no sh / awk shell pipelines)
    expect(parseXpropActiveWindowId("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00004")).toBe("0x3a00004");
    expect(parseXpropActiveWindowId("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0")).toBeNull();
    expect(parseXpropWmClass('WM_CLASS(STRING) = "code", "Code"')).toBe("Code");

    const x11Calls: string[] = [];
    const x11Exec = vi.fn(async (file: string, args: readonly string[]) => {
      x11Calls.push(file);
      if (file === "xprop" && args[0] === "-root") {
        return { stdout: "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2400007\n" };
      }
      if (file === "xprop" && args[0] === "-id") {
        return { stdout: 'WM_CLASS(STRING) = "google-chrome", "Google-chrome"\n' };
      }
      throw new Error("unexpected");
    });
    expect(
      await getFrontmostAppName("linux", { execFileFn: x11Exec, now: () => now, env: { DISPLAY: ":0" } }),
    ).toBe("Google Chrome");
    expect(x11Calls).toEqual(["xprop", "xprop"]);

    // 4) Linux missing xprop + xdotool: fails once and backs off for 5 minutes (no 15s process storm)
    resetFrontmostAppProbeStateForTests();
    const missingLinuxExec = vi.fn(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    expect(
      await getFrontmostAppName("linux", { execFileFn: missingLinuxExec, now: () => now, env: { DISPLAY: ":0" } }),
    ).toBeNull();
    expect(missingLinuxExec).toHaveBeenCalledTimes(2); // 1 xprop + 1 xdotool
    now += 60_000;
    expect(
      await getFrontmostAppName("linux", { execFileFn: missingLinuxExec, now: () => now, env: { DISPLAY: ":0" } }),
    ).toBeNull();
    expect(missingLinuxExec).toHaveBeenCalledTimes(2); // zero spawns during 5m backoff

    now += FRONTMOST_UNAVAILABLE_BACKOFF_MS;
    expect(
      await getFrontmostAppName("linux", { execFileFn: missingLinuxExec, now: () => now, env: { DISPLAY: ":0" } }),
    ).toBeNull();
    expect(missingLinuxExec).toHaveBeenCalledTimes(4); // retries after 5m backoff expires
  });
});
