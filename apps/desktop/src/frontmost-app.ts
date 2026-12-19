import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { logDesktopDiagIfUnexpected } from "./diag-log";
import { normalizeDesktopAppName } from "./helpers";

const execFileAsync = promisify(execFile);

/** Sample active foreground app every 15s (stats are reported in whole minutes, >=10s threshold). */
export const ACTIVE_APP_SAMPLE_MS = 15_000;
export const ACTIVE_APP_SAMPLE_SEC = ACTIVE_APP_SAMPLE_MS / 1000;

export const WINDOWS_FRONTMOST_PS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class MementoWin32Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($null -ne ($cmd = [Console]::In.ReadLine())) {
  if ($cmd -eq "EXIT") { break }
  $name = ""
  try {
    $hwnd = [MementoWin32Fg]::GetForegroundWindow()
    if ($hwnd -ne [IntPtr]::Zero) {
      [uint32]$fgPid = 0
      [void][MementoWin32Fg]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)
      if ($fgPid -gt 0) {
        $p = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
        if ($p) { $name = $p.ProcessName }
      }
    }
  } catch { $name = "" }
  [Console]::Out.WriteLine("APP:" + $name)
  [Console]::Out.Flush()
}
`.trim();

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export interface PersistentWatcherOptions {
  spawnFn?: typeof spawn;
  now?: () => number;
  readyTimeoutMs?: number;
  queryTimeoutMs?: number;
  restartCooldownMs?: number;
  maxCooldownMs?: number;
}

/**
 * Keeps a single lightweight hidden PowerShell worker on Windows so Win32 Add-Type compiles
 * once per session instead of spawning powershell.exe + csc.exe thousands of times a day.
 */
export class WindowsFrontmostAppWatcher {
  private child: ChildProcess | null = null;
  private ready = false;
  private readyPromise: Promise<boolean> | null = null;
  private readyResolve: ((ok: boolean) => void) | null = null;
  private pendingQuery: { resolve: (val: string | null) => void; timer: NodeJS.Timeout } | null = null;
  private inFlight: Promise<string | null> | null = null;
  private lineBuf = "";
  private disposed = false;
  private crashCount = 0;
  private cooldownUntil = 0;

  private readonly spawnFn: typeof spawn;
  private readonly now: () => number;
  private readonly readyTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly restartCooldownMs: number;
  private readonly maxCooldownMs: number;

  constructor(opts: PersistentWatcherOptions = {}) {
    this.spawnFn = opts.spawnFn ?? spawn;
    this.now = opts.now ?? Date.now;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 12_000;
    this.queryTimeoutMs = opts.queryTimeoutMs ?? 2_500;
    this.restartCooldownMs = opts.restartCooldownMs ?? 30_000;
    this.maxCooldownMs = opts.maxCooldownMs ?? 5 * 60_000;
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;
    if (line === "READY") {
      this.ready = true;
      this.crashCount = 0;
      const done = this.readyResolve;
      this.readyResolve = null;
      done?.(true);
      return;
    }
    if (line.startsWith("APP:") && this.pendingQuery) {
      const pending = this.pendingQuery;
      this.pendingQuery = null;
      clearTimeout(pending.timer);
      const rawName = line.slice(4).trim();
      pending.resolve(rawName || null);
    }
  }

  private cleanupChild(crashed: boolean): void {
    this.child = null;
    this.ready = false;
    this.lineBuf = "";
    if (this.readyResolve) {
      const done = this.readyResolve;
      this.readyResolve = null;
      done(false);
    }
    this.readyPromise = null;
    if (this.pendingQuery) {
      const pending = this.pendingQuery;
      this.pendingQuery = null;
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    if (crashed && !this.disposed) {
      const backoff = Math.min(this.maxCooldownMs, this.restartCooldownMs * 2 ** Math.min(this.crashCount, 4));
      this.crashCount += 1;
      this.cooldownUntil = this.now() + backoff;
    }
  }

  private ensureWorker(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.ready && this.child && !this.child.killed) return Promise.resolve(true);
    if (this.readyPromise) return this.readyPromise;
    if (this.now() < this.cooldownUntil) return Promise.resolve(false);

    const encoded = encodePowerShellCommand(WINDOWS_FRONTMOST_PS_SCRIPT);
    let proc: ChildProcess;
    try {
      proc = this.spawnFn(
        "powershell.exe",
        ["-NoProfile", "-NoLogo", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      this.cleanupChild(true);
      return Promise.resolve(false);
    }

    this.child = proc;
    this.ready = false;
    this.lineBuf = "";

    const p = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.readyResolve === finish) this.readyResolve = null;
        if (!ok && this.child === proc) {
          try {
            proc.kill();
          } catch (err) {
            logDesktopDiagIfUnexpected("frontmost.kill_unready_worker", err);
          }
          this.cleanupChild(true);
        }
        resolve(ok);
      };
      this.readyResolve = finish;
      const timer = setTimeout(() => finish(false), this.readyTimeoutMs);
      timer.unref?.();
    });
    this.readyPromise = p;

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.child !== proc) return;
      this.lineBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = this.lineBuf.split(/\r?\n/);
      this.lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.handleLine(line);
      }
    });

    proc.once("error", () => {
      if (this.child === proc) this.cleanupChild(true);
    });
    proc.once("exit", () => {
      if (this.child === proc) this.cleanupChild(!this.disposed);
    });

    return p;
  }

  async query(): Promise<string | null> {
    if (this.disposed) return null;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doQuery().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doQuery(): Promise<string | null> {
    const ok = await this.ensureWorker();
    if (!ok || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return null;
    }
    const proc = this.child;
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingQuery?.timer === timer) {
          this.pendingQuery = null;
          try {
            proc.kill();
          } catch (err) {
            logDesktopDiagIfUnexpected("frontmost.kill_timedout_worker", err);
          }
          this.cleanupChild(true);
          resolve(null);
        }
      }, this.queryTimeoutMs);
      timer.unref?.();
      this.pendingQuery = { resolve, timer };
      try {
        proc.stdin?.write("Q\n");
      } catch {
        if (this.pendingQuery?.timer === timer) {
          this.pendingQuery = null;
          clearTimeout(timer);
          this.cleanupChild(true);
          resolve(null);
        }
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    const proc = this.child;
    this.cleanupChild(false);
    if (!proc) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write("EXIT\n");
        proc.stdin.end();
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("frontmost.dispose_stdin", err);
    }
    const killTimer = setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch (err) {
        logDesktopDiagIfUnexpected("frontmost.dispose_kill", err);
      }
    }, 300);
    killTimer.unref?.();
  }
}

let windowsWatcher: WindowsFrontmostAppWatcher | null = null;

export function disposeFrontmostAppWatcher(): void {
  if (windowsWatcher) {
    windowsWatcher.dispose();
    windowsWatcher = null;
  }
}

export async function getFrontmostAppName(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (platform === "darwin") {
    try {
      const script = `tell application "System Events"
        set f to first application process whose frontmost is true
        return (name of f) & ":::" & (bundle identifier of f)
      end tell`;
      const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 3000 });
      const trimmed = (stdout || "").trim();
      if (!trimmed) return null;
      const [rawName, bundleId] = trimmed.split(":::");
      let name = (rawName || "").trim();
      if (bundleId === "com.google.antigravity" || name === "Antigravity") name = "Antigravity";
      else if (bundleId?.includes("workbuddy") || name.toLowerCase().includes("workbuddy")) name = "WorkBuddy";
      else if (bundleId === "com.microsoft.VSCode" || name === "Code") name = "VS Code";
      else if (bundleId === "com.google.Chrome") name = "Google Chrome";
      else if (bundleId === "com.tencent.xinWeChat") name = "微信";
      else if (bundleId === "com.apple.Terminal") name = "Terminal";
      else if (bundleId === "com.googlecode.iterm2") name = "iTerm2";
      else if (bundleId === "com.electron.memento" || bundleId === "com.ihasy.memento.desktop") name = "Memento";
      else if (bundleId === "com.apple.Safari") name = "Safari";
      else if (bundleId === "com.todesktop.230313mzl4w4u92" || name.toLowerCase().includes("cursor")) name = "Cursor";
      else if (bundleId === "com.electron.lark" || bundleId === "com.bytedance.feishu") name = "飞书";

      const res = normalizeDesktopAppName(name);
      return res || null;
    } catch {
      return null;
    }
  }
  if (platform === "win32") {
    try {
      if (!windowsWatcher) {
        windowsWatcher = new WindowsFrontmostAppWatcher();
      }
      const raw = await windowsWatcher.query();
      return raw ? normalizeDesktopAppName(raw) || null : null;
    } catch {
      return null;
    }
  }
  if (platform === "linux") {
    try {
      // 1. Try X11 / XWayland active window via xprop
      const script = `
        win_id=$(xprop -root _NET_ACTIVE_WINDOW 2>/dev/null | awk -F'# ' '{print $2}')
        if [ -n "$win_id" ] && [ "$win_id" != "0x0" ]; then
          xprop -id "$win_id" WM_CLASS 2>/dev/null | awk -F'"' '{print $(NF-1)}'
        fi
      `;
      const { stdout } = await execFileAsync("sh", ["-c", script], { timeout: 2000 });
      const raw = (stdout || "").trim();
      if (raw) {
        return normalizeDesktopAppName(raw) || null;
      }
      // 2. Fallback to xdotool
      const { stdout: xdoOut } = await execFileAsync("xdotool", ["getwindowfocus", "getwindowname"], { timeout: 1500 });
      const xdoRaw = (xdoOut || "").trim();
      return xdoRaw ? normalizeDesktopAppName(xdoRaw) || null : null;
    } catch {
      return null;
    }
  }
  return null;
}
