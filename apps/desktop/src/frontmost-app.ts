import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { logDesktopDiagIfUnexpected } from "./diag-log";
import { normalizeDesktopAppName } from "./helpers";

const execFileAsync = promisify(execFile);

/** Sample active foreground app every 30s (stats are reported in whole minutes, >=10s threshold). */
export const ACTIVE_APP_SAMPLE_MS = 30_000;
export const ACTIVE_APP_SAMPLE_SEC = ACTIVE_APP_SAMPLE_MS / 1000;
/** Backoff duration (5 min) when platform frontmost-app tools are missing or unsupported (e.g. Wayland). */
export const FRONTMOST_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;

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

interface MacFrontmostAsnCacheEntry {
  asn: string;
  name: string;
  bundleId: string;
  resolvedAppName: string | null;
}

let windowsWatcher: WindowsFrontmostAppWatcher | null = null;
let macLsappinfoUnavailableUntil = 0;
let macLastFrontmostAsn: MacFrontmostAsnCacheEntry | null = null;
let linuxXpropUnavailableUntil = 0;
let linuxXdotoolUnavailableUntil = 0;
let linuxProbeUnavailableUntil = 0;

export function disposeFrontmostAppWatcher(): void {
  if (windowsWatcher) {
    windowsWatcher.dispose();
    windowsWatcher = null;
  }
}

export function resetFrontmostAppProbeStateForTests(): void {
  macLsappinfoUnavailableUntil = 0;
  macLastFrontmostAsn = null;
  linuxXpropUnavailableUntil = 0;
  linuxXdotoolUnavailableUntil = 0;
  linuxProbeUnavailableUntil = 0;
}

function unescapeLsappinfoQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1").trim();
}

/** Parse `lsappinfo info -only name,bundleID <asn>` stdout into display name and bundle identifier. */
export function parseMacLsappinfoOutput(output: string): { name: string; bundleId: string } {
  const nameMatch = /"(?:LSDisplayName|name)"\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(output);
  const bundleMatch = /"(?:CFBundleIdentifier|bundleID)"\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(output);
  return {
    name: nameMatch?.[1] ? unescapeLsappinfoQuoted(nameMatch[1]) : "",
    bundleId: bundleMatch?.[1] ? unescapeLsappinfoQuoted(bundleMatch[1]) : "",
  };
}

/** Normalize macOS display name + bundle ID into canonical app usage name. */
export function resolveMacFrontmostAppName(rawName: string, bundleId: string): string | null {
  let name = (rawName || "").trim();
  const bid = (bundleId || "").trim();
  if (bid === "com.google.antigravity" || name === "Antigravity") name = "Antigravity";
  else if (bid.includes("workbuddy") || name.toLowerCase().includes("workbuddy")) name = "WorkBuddy";
  else if (bid === "com.microsoft.VSCode" || name === "Code") name = "VS Code";
  else if (bid === "com.google.Chrome") name = "Google Chrome";
  else if (bid === "com.tencent.xinWeChat") name = "微信";
  else if (bid === "com.apple.Terminal") name = "Terminal";
  else if (bid === "com.googlecode.iterm2") name = "iTerm2";
  else if (bid === "com.electron.memento" || bid === "com.ihasy.memento.desktop") name = "Memento";
  else if (bid === "com.apple.Safari") name = "Safari";
  else if (bid === "com.todesktop.230313mzl4w4u92" || name.toLowerCase().includes("cursor")) name = "Cursor";
  else if (bid === "com.electron.lark" || bid === "com.bytedance.feishu") name = "飞书";

  const res = normalizeDesktopAppName(name);
  return res || null;
}

/** Parse `xprop -root _NET_ACTIVE_WINDOW` stdout for the focused X11 window ID. */
export function parseXpropActiveWindowId(output: string): string | null {
  const match = /window id #\s*(0x[0-9a-f]+)/i.exec(output);
  const id = match?.[1]?.trim();
  if (!id || /^0x0+$/i.test(id)) return null;
  return id;
}

/** Parse `xprop -id <id> WM_CLASS` stdout for the application class name (last quoted string). */
export function parseXpropWmClass(output: string): string | null {
  const matches = [...output.matchAll(/"((?:\\.|[^"\\])*)"/g)];
  const last = matches[matches.length - 1]?.[1];
  return last ? last.replace(/\\(["\\])/g, "$1").trim() || null : null;
}

export type FrontmostExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number },
) => Promise<{ stdout: string }>;

export interface FrontmostAppQueryOptions {
  execFileFn?: FrontmostExecFileFn;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export async function getFrontmostAppName(
  platform: NodeJS.Platform = process.platform,
  opts: FrontmostAppQueryOptions = {},
): Promise<string | null> {
  const runExec: FrontmostExecFileFn =
    opts.execFileFn ??
    (async (file, args, options) => {
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" });
      return { stdout: res.stdout };
    });
  const now = opts.now ?? Date.now;

  if (platform === "darwin") {
    const t = now();
    if (t < macLsappinfoUnavailableUntil) return null;
    try {
      const { stdout: asnOut } = await runExec("lsappinfo", ["front"], { timeout: 2_000 });
      const asn = (asnOut || "").trim();
      if (!asn || asn === "[ NULL ]") return null;
      if (macLastFrontmostAsn && macLastFrontmostAsn.asn === asn) {
        return macLastFrontmostAsn.resolvedAppName;
      }
      const { stdout: infoOut } = await runExec("lsappinfo", ["info", "-only", "name,bundleID", asn], { timeout: 2_000 });
      const { name, bundleId } = parseMacLsappinfoOutput(infoOut || "");
      const resolvedAppName = resolveMacFrontmostAppName(name, bundleId);
      macLastFrontmostAsn = { asn, name, bundleId, resolvedAppName };
      return resolvedAppName;
    } catch {
      macLastFrontmostAsn = null;
      macLsappinfoUnavailableUntil = now() + FRONTMOST_UNAVAILABLE_BACKOFF_MS;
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
    const env = opts.env ?? process.env;
    const hasDisplay = Boolean(env.DISPLAY?.trim());
    const hasWayland = Boolean(env.WAYLAND_DISPLAY?.trim());
    // Pure Wayland (no XWayland DISPLAY) or headless Linux: X11 tools cannot inspect focused window.
    if (!hasDisplay) {
      return null;
    }
    const t = now();
    if (t < linuxProbeUnavailableUntil) {
      return null;
    }

    let xpropAttempted = false;
    let xpropFailed = false;
    if (t >= linuxXpropUnavailableUntil) {
      xpropAttempted = true;
      try {
        const { stdout: rootOut } = await runExec("xprop", ["-root", "_NET_ACTIVE_WINDOW"], { timeout: 1_500 });
        const winId = parseXpropActiveWindowId(rootOut || "");
        if (winId) {
          const { stdout: clsOut } = await runExec("xprop", ["-id", winId, "WM_CLASS"], { timeout: 1_500 });
          const raw = parseXpropWmClass(clsOut || "");
          if (raw) {
            return normalizeDesktopAppName(raw) || null;
          }
        }
      } catch {
        xpropFailed = true;
        linuxXpropUnavailableUntil = now() + FRONTMOST_UNAVAILABLE_BACKOFF_MS;
      }
    }

    let xdotoolFailed = false;
    if (t >= linuxXdotoolUnavailableUntil) {
      try {
        const { stdout: xdoOut } = await runExec("xdotool", ["getwindowfocus", "getwindowname"], { timeout: 1_500 });
        const xdoRaw = (xdoOut || "").trim();
        if (xdoRaw) {
          return normalizeDesktopAppName(xdoRaw) || null;
        }
      } catch {
        xdotoolFailed = true;
        linuxXdotoolUnavailableUntil = now() + FRONTMOST_UNAVAILABLE_BACKOFF_MS;
      }
    }

    // Both probes unavailable or empty under Wayland/XWayland: back off for 5 minutes to avoid child-process storms.
    const bothUnavailable =
      now() < linuxXpropUnavailableUntil && now() < linuxXdotoolUnavailableUntil;
    if (bothUnavailable || (hasWayland && (xpropAttempted || xpropFailed || xdotoolFailed))) {
      linuxProbeUnavailableUntil = now() + FRONTMOST_UNAVAILABLE_BACKOFF_MS;
    }
    return null;
  }
  return null;
}
