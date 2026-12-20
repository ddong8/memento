import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, open, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { homeDir, mementoDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { executionEnvironment, findExecutable } from "./exec-env.js";

/**
 * WorkBuddy (Tencent Cloud AI Agent) is driven over ACP (Agent Client Protocol) on a
 * loopback HTTP gateway (`127.0.0.1:<port>/api/v1/acp`). Tasks run through a small
 * Node ESM runner (`assets/workbuddy_cli.mjs`) that connects to the gateway.
 *
 * Up to 5.7 the desktop app kept such a gateway running (`~/.workbuddy/local-gateway`).
 * 5.8 removed it: each desktop conversation now runs its own CLI, which receives the
 * login over a private channel. So memento serves the gateway itself from the CLI the
 * app bundles (`cli/dist/codebuddy-lite-wb.mjs`). The user signs in once through a link
 * the task prints; the gateway keeps that login in a credential file of its own
 * (`auth/memento-gateway.info`, next to the desktop's `workbuddy-desktop.info`), so it
 * survives memento and device restarts without ever touching the desktop's login.
 *
 * A gateway runs every session in its own process directory (5.8.3 drops session/new's
 * `cwd`; the desktop app likewise runs one CLI per conversation and chdirs it). So each
 * task directory gets a gateway of its own, all sharing that credential file, the CLI
 * config dir and the session store; idle ones are stopped (reapWorkbuddyGateways).
 */
const runnerAsset = () =>
  process.env.MEMENTO_WORKBUDDY_RUNNER || fileURLToPath(new URL("../assets/workbuddy_cli.mjs", import.meta.url));

const RUNNER_MARKERS = [
  "discoverGateway",
  "/api/v1/acp/connect",
  "session/set_config_option",
  "bypassPermissions",
  "agent_thought_chunk",
  "SIGINT_SIGTERM_HANDLER",
  "MEMENTO_GATEWAY_FILE",
  "process.stdin.destroy()",
  "_codebuddy.ai/resolveInterruption",
  "keepsLogin",
  "NO_CLIENT_FS_TERMINAL",
  "UNHANDLED_CLIENT_REQUEST",
  "TASK_CWD_NOTE",
  "GATEWAY_PER_CWD",
  "PID_ALIVE_CHECK",
  "GATEWAY_ERROR_ENV",
];

/** Installs `~/.workbuddy/bin/workbuddy_cli.mjs` and a `workbuddy` wrapper on PATH. */
export async function ensureWorkbuddyCliInstalled(home = homeDir()): Promise<void> {
  try {
    const dir = join(home, ".workbuddy", "bin");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "workbuddy_cli.mjs");
    const current = await readFile(script, "utf8").catch(() => "");
    const target = await readFile(runnerAsset(), "utf8");
    if (current !== target || !RUNNER_MARKERS.every((m) => current.includes(m))) {
      await writeFile(script, target);
      if (process.platform !== "win32") await chmod(script, 0o755);
    }
    if (process.platform === "win32") {
      const cmdContent = `@echo off\r\nnode "${script}" %*\r\n`;
      const localCmd = join(dir, "workbuddy.cmd");
      if (!existsSync(localCmd)) await writeFile(localCmd, cmdContent);
      const winBin = join(home, "AppData", "Local", "workbuddy", "bin");
      await mkdir(winBin, { recursive: true });
      const cmd = join(winBin, "workbuddy.cmd");
      if (!existsSync(cmd)) await writeFile(cmd, cmdContent);
    } else {
      const shContent = `#!/bin/sh\nexec node "${script}" "$@"\n`;
      const wbWrapper = join(dir, "workbuddy");
      if (!existsSync(wbWrapper)) {
        await writeFile(wbWrapper, shContent);
        await chmod(wbWrapper, 0o755);
      }
      const localBin = join(home, ".local", "bin");
      await mkdir(localBin, { recursive: true });
      const wrapper = join(localBin, "workbuddy");
      if (!existsSync(wrapper)) {
        await writeFile(wrapper, shContent);
        await chmod(wrapper, 0o755);
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.installCliWrapper", err);
  }
}

export interface WorkbuddyGatewayInfo {
  endpoint: string;
  pid?: number;
  version?: string;
}

/** Finds an active WorkBuddy local gateway from `~/.workbuddy/local-gateway/state.json` or `~/.workbuddy/sessions/*.json`. */
export async function discoverWorkbuddyGateway(home = homeDir()): Promise<WorkbuddyGatewayInfo | null> {
  try {
    const lgState = join(home, ".workbuddy", "local-gateway", "state.json");
    if (existsSync(lgState)) {
      try {
        const lgData = JSON.parse(await readFile(lgState, "utf8")) as { port?: number; pid?: number };
        if (typeof lgData.port === "number" && lgData.port > 0 && (typeof lgData.pid !== "number" || pidAlive(lgData.pid))) {
          const ep = `http://127.0.0.1:${lgData.port}`;
          const res = await fetch(`${ep}/api/v1/health`, {
            signal: AbortSignal.timeout(1200),
          }).catch(() => null);
          if (res) {
            return {
              endpoint: ep,
              ...(typeof lgData.pid === "number" ? { pid: lgData.pid } : {}),
            };
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.discoverGateway.currentJson", err);
      }
    }

    const sessionsDir = join(home, ".workbuddy", "sessions");
    const names = (await readdir(sessionsDir)).filter((f) => f.endsWith(".json"));
    const withStat = await Promise.all(
      names.map(async (f) => {
        const p = join(sessionsDir, f);
        const st = await stat(p).catch(() => null);
        return st ? { path: p, mtime: st.mtimeMs } : null;
      }),
    );
    const sorted = withStat
      .filter((x): x is { path: string; mtime: number } => x !== null)
      .sort((a, b) => b.mtime - a.mtime);

    const candidates = sorted.slice(0, 5);
    if (!candidates.length) return null;
    const groupAc = new AbortController();
    const probe = async (item: { path: string; mtime: number }): Promise<WorkbuddyGatewayInfo> => {
      const data = JSON.parse(await readFile(item.path, "utf8")) as {
        endpoint?: string;
        pid?: number;
        version?: string;
      };
      if (!data.endpoint) throw new Error("missing endpoint");
      if (typeof data.pid === "number" && data.pid > 0 && !pidAlive(data.pid)) throw new Error("dead pid");
      const reqAc = new AbortController();
      const onGroupAbort = () => reqAc.abort();
      groupAc.signal.addEventListener("abort", onGroupAbort, { once: true });
      const timer = setTimeout(() => reqAc.abort(), 1200);
      timer.unref?.();
      try {
        const res = await fetch(`${data.endpoint}/api/v1/health`, { signal: reqAc.signal });
        if (!res) throw new Error("no response");
        return {
          endpoint: data.endpoint,
          ...(typeof data.pid === "number" ? { pid: data.pid } : {}),
          ...(typeof data.version === "string" ? { version: data.version } : {}),
        };
      } finally {
        clearTimeout(timer);
        groupAc.signal.removeEventListener("abort", onGroupAbort);
      }
    };
    try {
      const found = await Promise.any(candidates.map((item) => probe(item)));
      groupAc.abort();
      return found;
    } catch {
      return null;
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.discoverGateway.sessionsDir", err);
  }
  return null;
}

/** Known WorkBuddy desktop installation roots for this OS, most likely first. */
export function workbuddyInstallDirs(
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string[] {
  if (platform === "darwin") {
    return ["/Applications/WorkBuddy.app", join(home, "Applications", "WorkBuddy.app")];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const raw = [
      join(localAppData, "Programs", "WorkBuddy"),
      join(localAppData, "WorkBuddy"),
      join(programFiles, "WorkBuddy"),
      join(programFilesX86, "WorkBuddy"),
      "D:\\Program Files\\WorkBuddy",
      "D:\\Program Files (x86)\\WorkBuddy",
      "D:\\WorkBuddy",
      "E:\\Program Files\\WorkBuddy",
      "E:\\WorkBuddy",
      join(appData, "WorkBuddy"),
    ];
    const seen = new Set<string>();
    return raw.filter((d) => {
      const k = d.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return ["/opt/WorkBuddy", "/opt/workbuddy", "/usr/lib/workbuddy", join(home, ".local", "share", "WorkBuddy")];
}

/** Checks whether WorkBuddy desktop app or `~/.workbuddy` is present on this machine. */
export function isWorkbuddyInstalled(
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): boolean {
  if (existsSync(join(home, ".workbuddy")) || existsSync(join(home, ".codebuddy"))) return true;
  if (workbuddyInstallDirs(home, env, platform).some((d) => existsSync(d))) return true;
  if (platform === "linux" && existsSync("/usr/share/workbuddy")) return true;
  return false;
}

// ── WorkBuddy ≥ 5.8: memento's own gateway on the CLI the app bundles ─────

const LITE_CLI = ["app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"];

export interface WorkbuddyLiteCli {
  /** Node runtime to run it with: WorkBuddy's bundled node, system node, or Memento's own runtime. */
  node: string;
  /** `.../cli/dist/codebuddy-lite-wb.mjs` */
  entry: string;
  /** True when `node` is an Electron binary (`process.execPath`) and requires `ELECTRON_RUN_AS_NODE=1`. */
  useElectronNode?: boolean;
}

/** Extracts the active version from WorkBuddy ≥ 5.12's Windows `activation.record` (or a `current` pointer file). */
export function parseActivationRecordVersion(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  // Format observed on WorkBuddy 5.12.3 Windows:
  // WB-ACTIVATION-1 / <gen> / healthy / 5.12.3 / - / 0
  if (lines[0]!.startsWith("WB-ACTIVATION-") && lines[3] && lines[3] !== "-" && !/[\\/]/.test(lines[3])) {
    return lines[3];
  }
  for (const line of lines) {
    if (/^\d+\.\d+(?:\.\d+)*(?:[-+][\w.-]+)?$/.test(line)) return line;
  }
  return null;
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? "";
    const sb = pb[i] ?? "";
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return nb - na;
    return sb.localeCompare(sa);
  }
  return 0;
}

/**
 * Expands a WorkBuddy install root into candidate `resources` directories:
 * - macOS: `<app>/Contents/Resources`
 * - Windows / Linux ≥ 5.12 versioned layout: `<root>/versions/<active-or-newest>/resources`
 * - Windows / Linux 5.8–5.11 flat layout (or already a `versions/<ver>` dir): `<root>/resources`
 */
export function expandWorkbuddyResourceDirs(installDir: string, platform: NodeJS.Platform = process.platform): string[] {
  if (!installDir) return [];
  if (platform === "darwin") {
    if (installDir.endsWith(".app")) return [join(installDir, "Contents", "Resources")];
    if (basename(installDir) === "Resources") return [installDir];
    return [join(installDir, "Contents", "Resources"), join(installDir, "resources"), installDir];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string) => {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) return;
    seen.add(key);
    out.push(dir);
  };

  // WorkBuddy ≥ 5.12 on Windows places the app under `<installDir>/versions/<ver>/resources` with
  // `<installDir>/activation.record` naming the active version.
  const versionsDir = join(installDir, "versions");
  let activeVer: string | null = null;
  for (const pointer of [join(installDir, "activation.record"), join(versionsDir, "current"), join(installDir, "current")]) {
    try {
      activeVer = parseActivationRecordVersion(readFileSync(pointer, "utf8"));
      if (activeVer) break;
    } catch (err) {
      logDaemonDiagIfUnexpected("workbuddy.readActivationRecord", err, { pointer });
    }
  }
  if (activeVer) {
    push(join(versionsDir, activeVer, "resources"));
  }
  try {
    const subdirs = readdirSync(versionsDir)
      .filter((name) => !name.startsWith(".") && name !== "current" && name !== activeVer)
      .filter((name) => {
        try {
          return statSync(join(versionsDir, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort((a, b) => {
        const aComplete = existsSync(join(versionsDir, a, ".versioned-layout-complete.json")) ? 1 : 0;
        const bComplete = existsSync(join(versionsDir, b, ".versioned-layout-complete.json")) ? 1 : 0;
        if (aComplete !== bComplete) return bComplete - aComplete;
        return compareVersionsDesc(a, b);
      });
    for (const ver of subdirs) {
      push(join(versionsDir, ver, "resources"));
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.expandVersionedDirs", err, { versionsDir });
  }

  // Flat layout (WorkBuddy 5.8–5.11) or `installDir` already pointing at `versions/<ver>`
  push(join(installDir, "resources"));
  if (basename(installDir).toLowerCase() === "resources") push(installDir);
  return out;
}

/** WorkBuddy's app resources directories (holding `app.asar` / `app.asar.unpacked`), most likely first. */
export function workbuddyResourceDirs(home = homeDir(), env: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const install of workbuddyInstallDirs(home, env, platform)) {
    for (const resDir of expandWorkbuddyResourceDirs(install, platform)) {
      const key = platform === "win32" ? resDir.toLowerCase() : resDir;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(resDir);
    }
  }
  return out;
}

/** Parses `reg query ...\\workbuddy\\shell\\open\\command /ve` output (locale-independent) into install dirs. */
export function parseWindowsWorkbuddyRegCommand(stdout: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    const val = match[1].trim();
    const quoted = /^"([^"]+\.exe)"/i.exec(val)?.[1];
    const unquoted = !quoted ? /^([^\s"]+\.exe)(?:\s|$|,)/i.exec(val)?.[1] : undefined;
    const exePath = (quoted ?? unquoted)?.trim();
    if (!exePath) continue;
    const dir = win32.dirname(exePath);
    const key = dir.toLowerCase();
    if (dir && dir !== "." && !seen.has(key)) {
      seen.add(key);
      dirs.push(dir);
    }
  }
  return dirs;
}

/** Parses Windows process paths & Uninstall registry hints (ExecutablePath, InstallLocation, DisplayIcon, UninstallString) into install dirs. */
export function parseWindowsWorkbuddyHints(lines: string[]): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (d: string) => {
    const clean = d.trim().replace(/[\\/]+$/, "");
    if (!clean || clean === ".") return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(clean);
  };
  for (const raw of lines) {
    let s = raw.trim();
    if (!s) continue;
    const quoted = /^"([^"]+)"/.exec(s)?.[1];
    if (quoted) s = quoted.trim();
    s = s.replace(/,-?\d+$/, "").trim();
    const exeMatch = /^(.+?\.exe)(?:\s|$)/i.exec(s);
    const dir = exeMatch?.[1] ? win32.dirname(exeMatch[1]) : s;
    push(dir);
    // Running WorkBuddy-app.exe lives in `<installRoot>\versions\<ver>`: also record `<installRoot>`.
    const parent = win32.dirname(dir);
    if (win32.basename(parent).toLowerCase() === "versions") {
      push(win32.dirname(parent));
    }
  }
  return dirs;
}

let cachedWinInstallDirs: { dirs: string[]; expiresAt: number } | null = null;

/** Clears cached Windows WorkBuddy install discovery (used by tests). */
export function resetWorkbuddyDiscoveryCache(): void {
  cachedWinInstallDirs = null;
}

function queryRegWorkbuddyCommand(regKey: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      "reg",
      ["query", regKey, "/ve"],
      { timeout: 1500, windowsHide: true, maxBuffer: 256 * 1024 },
      (err, stdout) => resolve(err ? [] : parseWindowsWorkbuddyRegCommand(String(stdout || ""))),
    );
  });
}

function queryPsWorkbuddyInstallHints(): Promise<string[]> {
  const script = [
    "$out = @()",
    "Get-CimInstance Win32_Process -Filter \"Name='WorkBuddy-app.exe' OR Name='WorkBuddy.exe'\" -ErrorAction SilentlyContinue | ForEach-Object { if ($_.ExecutablePath) { $out += $_.ExecutablePath } }",
    "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*WorkBuddy*' } | ForEach-Object { if ($_.InstallLocation) { $out += $_.InstallLocation }; if ($_.DisplayIcon) { $out += $_.DisplayIcon }; if ($_.UninstallString) { $out += $_.UninstallString } }",
    "$out | Sort-Object -Unique",
  ].join("; ");
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 5000, windowsHide: true, maxBuffer: 512 * 1024 },
      (err, stdout) => resolve(err ? [] : parseWindowsWorkbuddyHints(String(stdout || "").split(/\r?\n/))),
    );
  });
}

/** Discovers custom Windows WorkBuddy install directories via URL protocol registry, running process, and Uninstall registry. */
async function discoverWindowsWorkbuddyInstallDirs(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const now = Date.now();
  if (cachedWinInstallDirs && cachedWinInstallDirs.expiresAt > now) return cachedWinInstallDirs.dirs;

  const regDirs = (
    await Promise.all([
      queryRegWorkbuddyCommand("HKCU\\Software\\Classes\\workbuddy\\shell\\open\\command"),
      queryRegWorkbuddyCommand("HKCR\\workbuddy\\shell\\open\\command"),
    ])
  ).flat();
  const hasCli = (dirs: string[]) =>
    dirs.some((d) => expandWorkbuddyResourceDirs(d, "win32").some((r) => existsSync(join(r, ...LITE_CLI))));

  let combined = parseWindowsWorkbuddyHints(regDirs);
  if (!hasCli(combined)) {
    const psDirs = await queryPsWorkbuddyInstallHints();
    combined = parseWindowsWorkbuddyHints([...combined, ...psDirs]);
  }
  cachedWinInstallDirs = {
    dirs: combined,
    expiresAt: now + (combined.length > 0 ? 5 * 60_000 : 30_000),
  };
  return combined;
}

/** The Node runtime WorkBuddy downloads for its CLI (`~/.workbuddy/binaries/node/versions/<current>`). */
export function workbuddyBundledNode(home = homeDir(), platform = process.platform): string | null {
  const versions = join(home, ".workbuddy", "binaries", "node", "versions");
  let names: string[] = [];
  try {
    const current = readFileSync(join(versions, "current"), "utf8").trim();
    if (current) names.push(current);
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.readVersionsCurrent", err, { versions });
  }
  try {
    const others = readdirSync(versions).filter((n) => !n.startsWith(".") && n !== "current" && !names.includes(n));
    names = [...names, ...others.sort().reverse()];
  } catch {
    return null;
  }
  for (const name of names) {
    const candidates =
      platform === "win32"
        ? [join(versions, name, "node.exe"), join(versions, name, "bin", "node.exe")]
        : [join(versions, name, "bin", "node")];
    for (const c of candidates) if (existsSync(c)) return c;
  }
  return null;
}

/** WorkBuddy ≥ 5.8's bundled CLI (synchronous scan of standard + versioned install paths). */
export function findWorkbuddyLiteCli(
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): WorkbuddyLiteCli | null {
  const override = env.MEMENTO_WORKBUDDY_CLI_ENTRY;
  const entry = [override, ...workbuddyResourceDirs(home, env, platform).map((d) => join(d, ...LITE_CLI))].find(
    (p): p is string => !!p && existsSync(p),
  );
  if (!entry) return null;
  return { node: workbuddyBundledNode(home, platform) ?? "node", entry };
}

/**
 * Full async WorkBuddy ≥ 5.8 CLI & Node runtime resolution:
 * 1) Standard + versioned (`versions/<ver>/resources`) install paths;
 * 2) On Windows, dynamic Registry / running-process discovery for custom install directories;
 * 3) Node runtime priority: WorkBuddy bundled node → system node via full executionEnvironment() → Memento's own runtime.
 */
export async function resolveWorkbuddyLiteCli(
  home = homeDir(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): Promise<WorkbuddyLiteCli | null> {
  let found = findWorkbuddyLiteCli(home, env, platform);
  if (!found && platform === "win32" && process.platform === "win32") {
    const extraInstalls = await discoverWindowsWorkbuddyInstallDirs();
    const entry = extraInstalls
      .flatMap((d) => expandWorkbuddyResourceDirs(d, platform))
      .map((d) => join(d, ...LITE_CLI))
      .find((p) => existsSync(p));
    if (entry) {
      found = { node: workbuddyBundledNode(home, platform) ?? "node", entry };
    }
  }
  if (!found) return null;
  if (found.node !== "node") return found;
  const execEnv = await executionEnvironment().catch(() => env);
  const systemNode = await findExecutable(["node"], execEnv);
  if (systemNode) return { ...found, node: systemNode };
  if (process.execPath && existsSync(process.execPath)) {
    return {
      ...found,
      node: process.execPath,
      ...(process.versions.electron ? { useElectronNode: true } : {}),
    };
  }
  return found;
}

export interface MementoWorkbuddyGateway {
  endpoint: string;
  password: string;
  pid: number;
  startedAt: number;
  /** The CLI it runs, to tell it from an unrelated process that later got the same pid. */
  entry?: string;
  /**
   * Where it keeps the login: "own-file" in its own credential file (kept across restarts), "memory" in the
   * process only (lost when it exits; 1.0.72 to 1.0.79, and CLIs that can't name their own file). Unset on
   * gateways from 1.0.71, which wrote it into the desktop's credential file.
   */
  credentials?: "memory" | "own-file";
  /** The directory its sessions run in; unset on the shared gateway, which runs in workbuddyCliDir. */
  cwd?: string;
  /** When a task last started or finished on it (falls back to startedAt). */
  lastUsedAt?: number;
}

/** A gateway as handed to a task: plus the file the runner reads it from (MEMENTO_WORKBUDDY_GATEWAY_FILE). */
export interface WorkbuddyGatewayHandle extends MementoWorkbuddyGateway {
  file: string;
}

/** The `authentication.id` memento's gateway runs under: the CLI names its credential file after it. */
export const WORKBUDDY_GATEWAY_AUTH_ID = "memento-gateway";

/**
 * What tells a CLI build names its credential file after the product's `authentication.id` (checked on 5.8.3)
 * and lets an inline ACC_PRODUCT_CONFIG_V3 set that id: the env config is deep-merged into the product's, so
 * the rest of it stays as shipped. A build missing any of these keeps the login in memory instead, since
 * writing it under the default id would sign the desktop app out.
 */
const OWN_LOGIN_MARKERS: RegExp[] = [
  /process\.env\.CODEBUDDY_CREDENTIALS_IN_MEMORY/,
  /getAuthSavePath\(\)\{let \w+=this\.productManager\.configuration\.getValue\(\)\?\.authentication\?\.id/,
  /function readEnvProductAuthId\(\)\{for\(let \w+ of \w+\)/,
  /\["ACC_PRODUCT_CONFIG_V3","ACC_PRODUCT_CONFIG_V2"\]/,
  /"ACC_PRODUCT_CONFIG"===\w+&&delete \w+\.authentication/,
];

/** Product config the CLI would take from memento's environment (set when memento itself runs under WorkBuddy). */
const INHERITED_PRODUCT_CONFIG = ["ACC_PRODUCT_CONFIG_PATH", "ACC_PRODUCT_CONFIG_V3", "ACC_PRODUCT_CONFIG_V2", "ACC_PRODUCT_CONFIG"];

const ownLoginSupport = new Map<string, boolean>();

/** Whether the gateway on this CLI can keep its login in its own credential file (see OWN_LOGIN_MARKERS). */
export async function workbuddyCliKeepsOwnLogin(entry: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  // Its id would lose to one inherited from WorkBuddy's own product config.
  if (INHERITED_PRODUCT_CONFIG.some((k) => env[k])) return false;
  const st = await stat(entry).catch(() => null);
  if (!st) return false;
  const key = `${entry}\0${st.mtimeMs}\0${st.size}`;
  let ok = ownLoginSupport.get(key);
  if (ok === undefined) {
    const code = await readFile(entry, "utf8").catch(() => "");
    ok = OWN_LOGIN_MARKERS.every((m) => m.test(code));
    ownLoginSupport.set(key, ok);
  }
  return ok;
}

/** The environment the gateway runs with: its CLI config dir, and where it keeps the login. */
export function workbuddyGatewayEnv(dir: string, credentials: "memory" | "own-file", env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...env,
    CODEBUDDY_CONFIG_DIR: dir,
    // 5.8 ships only the lite bundle; without this the CLI looks for the removed full one.
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
    SERVER__HOST: "127.0.0.1",
  };
  if (credentials === "own-file") {
    // The login goes to `<CodeBuddyExtension>/Data/Public/auth/<authentication.id>.info` whatever
    // CODEBUDDY_CONFIG_DIR says; under the default id that is the desktop's own file, and writing it signs the app out.
    delete out.CODEBUDDY_CREDENTIALS_IN_MEMORY;
    out.ACC_PRODUCT_CONFIG_V3 = JSON.stringify({ authentication: { id: WORKBUDDY_GATEWAY_AUTH_ID } });
  } else {
    out.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
  }
  return out;
}

/** Where the runner finds the shared gateway (0600, it holds the gateway password). */
export const workbuddyGatewayFile = (home = homeDir()) => join(mementoDir(home), "workbuddy-gateway.json");
/** One file per directory gateway, named by a hash of the directory. */
export const workbuddyGatewaysDir = (home = homeDir()) => join(mementoDir(home), "workbuddy-gateways");
/** The gateway's CLI config, sessions and logs; deliberately not `~/.workbuddy` (that one is the app's). */
export const workbuddyCliDir = (home = homeDir()) => join(mementoDir(home), "workbuddy-cli");

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The path the CLI sees for a directory (it canonicalises with realpath too). */
function canonicalDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** Whether the file belongs to a directory gateway (not the shared one). */
export const isWorkbuddyDirGateway = (file: string, home = homeDir()) => dirname(file) === workbuddyGatewaysDir(home);

/** The file of the gateway serving `cwd` (the shared one without a directory). */
export function workbuddyGatewayFileFor(cwd: string | undefined, home = homeDir()): string {
  if (!cwd) return workbuddyGatewayFile(home);
  const key = createHash("sha256").update(canonicalDir(cwd)).digest("hex").slice(0, 16);
  return join(workbuddyGatewaysDir(home), `${key}.json`);
}

/** How long a directory gateway may sit idle before it is stopped (MEMENTO_WORKBUDDY_GATEWAY_IDLE_MINUTES, default 30). */
export function workbuddyGatewayIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.MEMENTO_WORKBUDDY_GATEWAY_IDLE_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
}

/** How many directory gateways may run at once (MEMENTO_WORKBUDDY_GATEWAY_MAX, default 4); busy ones are never stopped. */
export function workbuddyGatewayMax(env: NodeJS.ProcessEnv = process.env): number {
  const max = Math.floor(Number(env.MEMENTO_WORKBUDDY_GATEWAY_MAX));
  return Number.isFinite(max) && max > 0 ? max : 4;
}

/** Headers every request to memento's WorkBuddy gateway needs. */
export const workbuddyGatewayHeaders = (password: string): Record<string, string> => ({
  Authorization: `Bearer ${password}`,
  "x-codebuddy-request": "1",
});

/** Pulls the endpoint and password out of the CLI's `--serve` banner (it is printed with ANSI colours). */
export function parseGatewayBanner(text: string): { endpoint: string; password: string } | null {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const endpoint = /Endpoint\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(plain)?.[1];
  const password = /Password\s+(\S+)/.exec(plain)?.[1];
  return endpoint && password ? { endpoint, password } : null;
}

const pidAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
};

async function gatewayHealthy(gw: MementoWorkbuddyGateway): Promise<boolean> {
  if (!pidAlive(gw.pid)) return false;
  const res = await fetch(`${gw.endpoint}/api/v1/health`, {
    headers: workbuddyGatewayHeaders(gw.password),
    signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  return !!res?.ok;
}

async function readGatewayFile(file: string): Promise<MementoWorkbuddyGateway | null> {
  try {
    const gw = JSON.parse(await readFile(file, "utf8")) as Partial<MementoWorkbuddyGateway>;
    if (typeof gw.endpoint === "string" && typeof gw.password === "string" && typeof gw.pid === "number") {
      return {
        endpoint: gw.endpoint,
        password: gw.password,
        pid: gw.pid,
        startedAt: gw.startedAt ?? 0,
        ...(typeof gw.entry === "string" ? { entry: gw.entry } : {}),
        ...(gw.credentials === "memory" || gw.credentials === "own-file" ? { credentials: gw.credentials } : {}),
        ...(typeof gw.cwd === "string" ? { cwd: gw.cwd } : {}),
        ...(typeof gw.lastUsedAt === "number" ? { lastUsedAt: gw.lastUsedAt } : {}),
      };
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.readManagedGateway", err);
  }
  return null;
}

async function writeGatewayFile(file: string, gw: MementoWorkbuddyGateway): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(gw), { mode: 0o600 });
  try {
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function summarizeGatewayLog(raw: string): string {
  const clean = raw
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(Password\s+)\S+/gi, "$1***")
    .replace(/(password=)[^\s&]+/gi, "$1***");
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-3).join(" | ").slice(0, 300);
}

async function startGateway(
  home: string,
  cli: WorkbuddyLiteCli,
  credentials: "memory" | "own-file",
  timeoutMs: number,
  file: string,
  cwd?: string,
): Promise<MementoWorkbuddyGateway> {
  const dir = workbuddyCliDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dir, 0o700);
  // The banner (with the password) goes to a private log rather than a pipe nobody drains after start-up.
  let logPath = join(dir, "gateway.log");
  if (cwd) {
    await mkdir(join(dir, "gateways"), { recursive: true, mode: 0o700 });
    logPath = join(dir, "gateways", `${basename(file, ".json")}.log`);
  }
  const baseEnv: NodeJS.ProcessEnv = { ...(await executionEnvironment().catch(() => process.env)) };
  if (cli.useElectronNode) {
    baseEnv.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    if (cli.node !== "node" && existsSync(cli.node)) {
      const nodeDir = dirname(cli.node);
      const isWin = process.platform === "win32";
      const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      const sep = isWin ? ";" : ":";
      const parts = (baseEnv[pathKey] ?? "").split(sep).filter(Boolean);
      const has = parts.some((p) => (isWin ? p.toLowerCase() === nodeDir.toLowerCase() : p === nodeDir));
      if (!has) baseEnv[pathKey] = [...parts, nodeDir].join(sep);
    }
  }
  const fd = openSync(logPath, "w", 0o600);
  let pid: number | undefined;
  let spawnError: Error | undefined;
  try {
    const child = spawn(cli.node, [cli.entry, "--serve", "--host", "127.0.0.1"], {
      // Config, sessions and login stay shared; only the directory sessions run in differs.
      cwd: cwd ?? dir,
      env: workbuddyGatewayEnv(dir, credentials, baseEnv),
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    // A failed spawn (no pid) is reported below; without a listener its error event would crash the daemon.
    child.on("error", (err) => {
      spawnError = err;
    });
    child.unref();
    pid = child.pid;
  } finally {
    closeSync(fd);
  }
  if (!pid) {
    throw new Error(`WorkBuddy gateway did not start${spawnError ? `: ${spawnError.message}` : ""}`);
  }

  const readBoundedGatewayLog = async (maxBytes = 64 * 1024): Promise<string> => {
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(logPath, "r");
      const { size } = await fh.stat();
      const len = Math.min(size, maxBytes);
      if (len <= 0) return "";
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, size - len);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch {
      return "";
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const banner = parseGatewayBanner(await readBoundedGatewayLog());
    if (banner) {
      const now = Date.now();
      const gw: MementoWorkbuddyGateway = {
        ...banner,
        pid,
        startedAt: now,
        lastUsedAt: now,
        entry: cli.entry,
        credentials,
        ...(cwd ? { cwd } : {}),
      };
      if (await gatewayHealthy(gw)) {
        await writeGatewayFile(file, gw);
        return gw;
      }
    }
    if (!pidAlive(pid)) break;
  }
  try {
    process.kill(pid);
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.killPid", err, { pid });
  }
  const detail = summarizeGatewayLog(await readBoundedGatewayLog());
  throw new Error(`WorkBuddy gateway did not come up (see ${logPath})${detail ? `: ${detail}` : ""}`);
}

/** The process's command line ("" when it is gone or can't be read). */
function processCommandLine(pid: number): Promise<string> {
  return new Promise((resolve) => {
    const done = (err: Error | null, out: string | Buffer) => resolve(err ? "" : String(out).trim());
    if (process.platform === "win32") {
      execFile(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { windowsHide: true, timeout: 8000 },
        done,
      );
    } else {
      execFile("ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 3000 }, done);
    }
  });
}

/**
 * Stops a gateway memento started, after checking the pid still belongs to it (pids get reused after a reboot).
 * Returns whether it is gone: stopped, already exited, or the pid now another program's. False when it is still
 * running or its command line couldn't be read.
 */
async function killGateway(gw: MementoWorkbuddyGateway, cli: Pick<WorkbuddyLiteCli, "entry">): Promise<boolean> {
  if (!pidAlive(gw.pid)) return true;
  const cmd = await processCommandLine(gw.pid);
  if (!cmd) return !pidAlive(gw.pid);
  // Gateways from before 1.0.72 didn't record their CLI: it was the one installed now.
  const expectedEntry = gw.entry ?? cli.entry;
  const cmdNorm = process.platform === "win32" ? cmd.toLowerCase() : cmd;
  const entryNorm = process.platform === "win32" ? expectedEntry.toLowerCase() : expectedEntry;
  if (!cmdNorm.includes("--serve") || !cmdNorm.includes(entryNorm)) return true;
  if (process.platform === "win32") {
    const killedViaTaskkill = await new Promise<boolean>((resolve) => {
      execFile("taskkill", ["/F", "/T", "/PID", String(gw.pid)], { windowsHide: true, timeout: 5000 }, (err) => {
        resolve(!err);
      });
    });
    if (!killedViaTaskkill && pidAlive(gw.pid)) {
      try {
        process.kill(gw.pid, "SIGKILL");
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.stopGateway.winSigkill", err, { pid: gw.pid });
      }
    }
    for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 50));
    return !pidAlive(gw.pid);
  }
  try {
    process.kill(gw.pid, "SIGTERM");
  } catch {
    return !pidAlive(gw.pid);
  }
  for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (pidAlive(gw.pid)) {
    try {
      process.kill(gw.pid, "SIGKILL");
    } catch (err) {
      logDaemonDiagIfUnexpected("workbuddy.stopGateway.posixSigkill", err, { pid: gw.pid });
    }
    for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(gw.pid);
}

/** Starts in flight, per gateway file. */
const gatewayStarts = new Map<string, Promise<WorkbuddyGatewayHandle>>();

/** Where WorkBuddy saves logins: `<CodeBuddyExtension>/Data/Public/auth` (the CLI's FilePathService.getBasePath). */
export function workbuddyAuthDir(home = homeDir(), platform: NodeJS.Platform = process.platform): string {
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support", "CodeBuddyExtension")
      : platform === "win32"
        ? join(home, "AppData", "Local", "CodeBuddyExtension")
        : join(home, ".local", "share", "CodeBuddyExtension");
  return join(base, "Data", "Public", "auth");
}

/**
 * Whether the gateways' own login file exists: `memento-gateway.info`, or with the suffix the CLI's
 * resolveCustomAuthId adds for a custom endpoint.
 */
export async function workbuddyGatewayLoginSaved(home = homeDir()): Promise<boolean> {
  const id = WORKBUDDY_GATEWAY_AUTH_ID;
  const names = await readdir(workbuddyAuthDir(home)).catch(() => [] as string[]);
  return names.some((n) => n === `${id}.info` || (n.startsWith(`${id}-`) && n.endsWith(".info")));
}

/**
 * Whether the only WorkBuddy login is in the memory of a shared gateway from before logins were kept
 * in a file. A directory gateway would then have to sign in again (from a phone nobody can), so tasks
 * stay on the shared one until it exits; the next gateway saves its login and directories take over.
 */
async function loginOnlyInSharedMemory(home: string): Promise<boolean> {
  if (await workbuddyGatewayLoginSaved(home)) return false;
  const shared = await readGatewayFile(workbuddyGatewayFile(home));
  if (shared?.credentials !== "memory" || !pidAlive(shared.pid)) return false;
  // Can't tell (busy or hung): keep the login rather than risk a sign-in.
  return (await gatewaySignedIn(shared)) !== false;
}

/** Whether the gateway has a WorkBuddy account signed in (null when it can't tell). */
async function gatewaySignedIn(gw: MementoWorkbuddyGateway): Promise<boolean | null> {
  const res = await fetch(`${gw.endpoint}/api/v1/auth/account/status`, {
    headers: workbuddyGatewayHeaders(gw.password),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as { data?: { authenticated?: unknown } } | null;
  return typeof data?.data?.authenticated === "boolean" ? data.data.authenticated : null;
}

/**
 * Makes sure the WorkBuddy gateway for `cwd` is running on WorkBuddy ≥ 5.8 and returns it
 * (null when WorkBuddy predates 5.8 or isn't installed). A gateway left by an earlier
 * daemon is reused, and a new one picks up the login its predecessor saved.
 *
 * Each directory gets its own gateway only while the login lives in its own file, which they
 * all share; a login in memory would need signing in once per gateway, so then every task
 * goes to the shared one and is told its directory in the prompt. That includes a shared gateway
 * still holding the only login in memory (see loginOnlyInSharedMemory).
 *
 * `busy` / `inUse` (gateway files): another task is on it right now, so it must not be restarted
 * just to move its login out of memory.
 */
export async function ensureWorkbuddyGateway(
  home = homeDir(),
  options: { cli?: WorkbuddyLiteCli | null; timeoutMs?: number; busy?: boolean; cwd?: string; inUse?: ReadonlySet<string> } = {},
): Promise<WorkbuddyGatewayHandle | null> {
  const cli = options.cli === undefined ? await resolveWorkbuddyLiteCli(home) : options.cli;
  if (!cli) return null;
  const credentials = (await workbuddyCliKeepsOwnLogin(cli.entry)) ? "own-file" : "memory";
  let cwd = options.cwd && credentials === "own-file" && isDirectory(options.cwd) ? canonicalDir(options.cwd) : undefined;
  if (cwd && (await loginOnlyInSharedMemory(home))) cwd = undefined;
  const file = workbuddyGatewayFileFor(cwd, home);
  const busy = !!options.busy || !!options.inUse?.has(file);
  let pending = gatewayStarts.get(file);
  if (!pending) {
    pending = (async (): Promise<WorkbuddyGatewayHandle> => {
      const existing = await readGatewayFile(file);
      if (existing) {
        if (existing.credentials && (await gatewayHealthy(existing))) {
          // One holding the login in memory moves to its own file when that loses nothing: no task is on it and
          // nobody is signed in. A signed-in one stays until it exits; from the next one on, logins are kept.
          const move =
            existing.credentials === "memory" &&
            credentials === "own-file" &&
            !busy &&
            (await gatewaySignedIn(existing)) === false;
          if (!move) {
            const used = { ...existing, lastUsedAt: Date.now() };
            await writeGatewayFile(file, used).catch(() => {});
            return { ...used, file };
          }
        }
        // Hung, one that saves its login into the desktop's credential file, or one moving its login out of memory.
        await killGateway(existing, cli);
      }
      return { ...(await startGateway(home, cli, credentials, options.timeoutMs ?? 45_000, file, cwd)), file };
    })().finally(() => gatewayStarts.delete(file));
    gatewayStarts.set(file, pending);
  }
  return pending;
}

/** Marks a gateway as just used (a task on it finished), so the idle clock starts from now. */
export async function touchWorkbuddyGateway(file: string): Promise<void> {
  const gw = await readGatewayFile(file);
  if (gw) await writeGatewayFile(file, { ...gw, lastUsedAt: Date.now() }).catch(() => {});
}

/** Stops a gateway memento started and forgets it (its login stays in its credential file). Returns whether it is gone. */
export async function stopWorkbuddyGateway(file: string, home = homeDir()): Promise<boolean> {
  if (gatewayStarts.has(file)) return false;
  const gw = await readGatewayFile(file);
  if (!gw) return true;
  const entry = gw.entry ?? (await resolveWorkbuddyLiteCli(home))?.entry;
  if (!entry || !(await killGateway(gw, { entry }))) return false;
  await unlink(file).catch(() => {});
  return true;
}

/**
 * Stops directory gateways nobody has used for `idleMs`, then the least recently used beyond `max`;
 * never one in `inUse`. The shared gateway goes too once idle, but only while logins are kept in a file
 * (a login in its memory would be lost). Returns the files of the gateways stopped.
 */
export async function reapWorkbuddyGateways(
  home = homeDir(),
  options: { inUse?: ReadonlySet<string>; idleMs?: number; max?: number; cli?: WorkbuddyLiteCli | null; now?: number } = {},
): Promise<string[]> {
  const cli = options.cli === undefined ? await resolveWorkbuddyLiteCli(home) : options.cli;
  const inUse = options.inUse ?? new Set<string>();
  const idleMs = options.idleMs ?? workbuddyGatewayIdleMs();
  const max = options.max ?? workbuddyGatewayMax();
  const now = options.now ?? Date.now();
  const dir = workbuddyGatewaysDir(home);
  // One starting right now counts as busy: its file is about to be (re)written.
  const busy = (file: string) => inUse.has(file) || gatewayStarts.has(file);
  const idle = (gw: MementoWorkbuddyGateway) => now - (gw.lastUsedAt ?? gw.startedAt) >= idleMs;
  const stopped: string[] = [];
  const stop = async (file: string, gw: MementoWorkbuddyGateway) => {
    if (busy(file)) return false;
    const entry = gw.entry ?? cli?.entry;
    if (!entry || !(await killGateway(gw, { entry }))) return false;
    await unlink(file).catch(() => {});
    stopped.push(file);
    return true;
  };

  const live: { file: string; gw: MementoWorkbuddyGateway }[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    const gw = await readGatewayFile(file);
    if (!gw) continue;
    if (!busy(file) && !pidAlive(gw.pid)) {
      await unlink(file).catch(() => {});
      continue;
    }
    if (idle(gw) && (await stop(file, gw))) continue;
    live.push({ file, gw });
  }
  const lastUsed = (gw: MementoWorkbuddyGateway) => gw.lastUsedAt ?? gw.startedAt;
  const spare = live.filter((g) => !busy(g.file)).sort((a, b) => lastUsed(a.gw) - lastUsed(b.gw));
  for (let extra = live.length - max; extra > 0 && spare.length; ) {
    const g = spare.shift()!;
    if (await stop(g.file, g.gw)) extra--;
  }

  // The shared gateway only once nothing would be lost: its login is in its file, and new tasks go to directory
  // gateways (the CLI keeps logins in a file).
  const sharedFile = workbuddyGatewayFile(home);
  const shared = cli && !busy(sharedFile) ? await readGatewayFile(sharedFile) : null;
  if (shared?.credentials === "own-file" && pidAlive(shared.pid) && idle(shared) && (await workbuddyCliKeepsOwnLogin(cli!.entry))) {
    await stop(sharedFile, shared);
  }
  return stopped;
}

/** djb2 over the UTF-8 bytes, base 36, exactly as the CLI's compressWorkspacePathName hashes long names. */
function djb2Base36(text: string): string {
  let n = 5381;
  for (const b of Buffer.from(text, "utf8")) n = (33 * n) ^ b;
  return (n >>> 0).toString(36);
}

/** The CLI's folder name for a working directory under `projects/` (PathUtils.compressPath on 5.8.3). */
export function workbuddyProjectDirName(dir: string): string {
  const base = canonicalDir(dir).replace(/[/\\:]/g, "-").replace(/^-+/, "").replace(/-+$/, "").replace(/-+/g, "-");
  if (Buffer.byteLength(base, "utf8") <= 255) return base;
  let head = "";
  let bytes = 0;
  for (const ch of base) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > 180) break;
    bytes += n;
    head += ch;
  }
  return `${head}-${djb2Base36(base)}`;
}

export async function atomicCopyFile(
  from: string,
  to: string,
  opts?: { platform?: NodeJS.Platform; renameImpl?: typeof rename },
): Promise<boolean> {
  const srcSt = await stat(from);
  const dstSt = await stat(to).catch(() => null);
  if (dstSt?.isFile() && dstSt.size === srcSt.size && dstSt.mtimeMs >= srcSt.mtimeMs - 0.5 && dstSt.mtimeMs - srcSt.mtimeMs <= 1.5) {
    return false;
  }
  const tmp = `${to}.memento-${process.pid}-${Date.now()}.tmp`;
  // OS-level copyFile streams/clones without buffering multi-hundred-MB session transcripts into JS RAM.
  await copyFile(from, tmp);
  const doRename = opts?.renameImpl ?? rename;
  const platform = opts?.platform ?? process.platform;
  try {
    await doRename(tmp, to);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
      await copyFile(from, to);
    } else {
      throw err;
    }
  }
  // Round up to the next whole ms so destination mtime is never truncated behind sub-ms source mtime on APFS/ext4.
  const targetMtimeSec = Math.ceil(srcSt.mtimeMs) / 1000;
  await utimes(to, srcSt.atimeMs / 1000, targetMtimeSec).catch(() => {});
  return true;
}

interface SqliteDbLike {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
    all: (...args: unknown[]) => Record<string, unknown>[];
    run: (...args: unknown[]) => void;
  };
  exec: (sql: string) => void;
  close: () => void;
}

function openSqlite(dbPath: string, readOnly = false): SqliteDbLike | null {
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteDbLike;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    const db = readOnly ? new sqlite.DatabaseSync(dbPath, { readOnly: true }) : new sqlite.DatabaseSync(dbPath);
    if (!readOnly) db.exec("PRAGMA busy_timeout = 1500");
    return db;
  } catch {
    return null;
  }
}

/** Finds an existing WorkBuddy Desktop session folder (`~/.workbuddy/projects/<dir>`) for `sessionId`, if any. */
export async function findWorkbuddyDesktopSessionDir(sessionId: string, home = homeDir()): Promise<string | null> {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  const projects = join(home, ".workbuddy", "projects");
  let best: { dir: string; mtime: number } | null = null;
  for (const name of await readdir(projects).catch(() => [] as string[])) {
    const dir = join(projects, name);
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { dir, mtime: st.mtimeMs };
  }
  return best?.dir ?? null;
}

const WORKBUDDY_DESKTOP_SESSION_CACHE_TTL_MS = 10_000;
const desktopSessionCache = new Map<string, { at: number; mtimeMs: number; sessions: Set<string> }>();

/** Clears cached `~/.workbuddy/projects` session listings (for tests and immediate post-sync invalidation). */
export function resetWorkbuddyDesktopSessionCache(home?: string): void {
  if (home !== undefined) desktopSessionCache.delete(home);
  else desktopSessionCache.clear();
}

/** Synchronous check whether `~/.workbuddy/projects` already holds `<sessionId>.jsonl` (cached per projects dir mtime / 10s TTL). */
export function hasWorkbuddyDesktopSession(sessionId: string, home = homeDir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const projects = join(home, ".workbuddy", "projects");
  let mtimeMs = -1;
  try {
    mtimeMs = statSync(projects).mtimeMs;
  } catch {
    desktopSessionCache.delete(home);
    return false;
  }
  const now = Date.now();
  const cached = desktopSessionCache.get(home);
  if (cached && cached.mtimeMs === mtimeMs && now - cached.at < WORKBUDDY_DESKTOP_SESSION_CACHE_TTL_MS) {
    return cached.sessions.has(sessionId);
  }
  const sessions = new Set<string>();
  try {
    for (const name of readdirSync(projects)) {
      let entries: string[];
      try {
        entries = readdirSync(join(projects, name));
      } catch {
        continue;
      }
      for (const f of entries) {
        if (f.endsWith(".jsonl")) sessions.add(f.slice(0, -".jsonl".length));
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.scanDesktopSessions", err);
  }
  if (!desktopSessionCache.has(home) && desktopSessionCache.size >= 16) {
    const oldest = desktopSessionCache.keys().next().value;
    if (oldest !== undefined) desktopSessionCache.delete(oldest);
  }
  desktopSessionCache.set(home, { at: now, mtimeMs, sessions });
  return sessions.has(sessionId);
}

/**
 * Lets `cwd`'s gateway resume a session that ran in another directory OR in the native WorkBuddy Desktop /
 * CodeBuddy CLI (`~/.workbuddy/projects`, `~/.codebuddy/projects`). Searches all three project roots and
 * picks the newest transcript; if the target already exists, only refreshes it when an external desktop/CLI
 * copy is strictly newer or larger (so desktop turns flow seamlessly into Memento without overwriting newer
 * managed-gateway turns). Copies (never moves) transcript, meta file, and folder (tool results, subagents).
 */
export async function adoptWorkbuddySession(sessionId: string, cwd: string, home = homeDir()): Promise<boolean> {
  // Session ids are UUIDs; anything else could reach outside the folder.
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const cliProjects = join(workbuddyCliDir(home), "projects");
  const target = join(cliProjects, workbuddyProjectDirName(cwd));
  const targetJsonl = join(target, `${sessionId}.jsonl`);
  const targetStat = await stat(targetJsonl).catch(() => null);

  const roots: { dir: string; external: boolean }[] = [
    { dir: cliProjects, external: false },
    { dir: join(home, ".workbuddy", "projects"), external: true },
    { dir: join(home, ".codebuddy", "projects"), external: true },
  ];

  let source: { dir: string; mtime: number; size: number; external: boolean } | null = null;
  for (const root of roots) {
    for (const name of await readdir(root.dir).catch(() => [] as string[])) {
      const dir = join(root.dir, name);
      if (dir === target) continue;
      const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
      if (!st?.isFile()) continue;
      const better =
        !source ||
        st.mtimeMs > source.mtime ||
        (st.mtimeMs === source.mtime && st.size > source.size);
      if (better) source = { dir, mtime: st.mtimeMs, size: st.size, external: root.external };
    }
  }
  if (!source) return false;
  if (targetStat?.isFile()) {
    // Keep the target when it already exists unless an external Desktop/CodeBuddy copy clearly moved ahead.
    const externalAhead = source.external && (source.mtime > targetStat.mtimeMs + 10 || source.size > targetStat.size);
    if (!externalAhead) return false;
  }

  await mkdir(target, { recursive: true });
  const subFrom = join(source.dir, sessionId);
  if (existsSync(subFrom)) {
    await cp(subFrom, join(target, sessionId), { recursive: true, force: true }).catch(() => {});
  }
  for (const entry of [`${sessionId}.meta.json`, `${sessionId}.jsonl`]) {
    const from = join(source.dir, entry);
    if (existsSync(from)) await atomicCopyFile(from, join(target, entry));
  }
  return true;
}

/**
 * Syncs a session run on Memento's managed WorkBuddy gateway (`~/.memento/workbuddy-cli/projects`) back into
 * WorkBuddy Desktop's own store (`~/.workbuddy/projects` + `~/.workbuddy/workbuddy.db`) so conversations
 * started or continued in Memento appear and stay resumable in WorkBuddy Desktop in real time.
 */
export async function syncWorkbuddySessionToDesktop(
  sessionId: string,
  opts: { cwd?: string; gatewayCwd?: string; title?: string; home?: string; status?: "running" | "completed" } = {},
): Promise<{ synced: boolean; targetPath?: string; dbUpdated?: boolean }> {
  if (!/^[\w-]+$/.test(sessionId)) return { synced: false };
  const home = opts.home ?? homeDir();
  const desktopRoot = join(home, ".workbuddy");
  if (!existsSync(desktopRoot)) return { synced: false };

  const cliProjects = join(workbuddyCliDir(home), "projects");
  let source: { dir: string; mtime: number; size: number } | null = null;
  const preferredDirs: string[] = [];
  if (opts.gatewayCwd) preferredDirs.push(join(cliProjects, workbuddyProjectDirName(opts.gatewayCwd)));
  if (opts.cwd) preferredDirs.push(join(cliProjects, workbuddyProjectDirName(opts.cwd)));
  for (const dir of preferredDirs) {
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!source || st.mtimeMs > source.mtime || (st.mtimeMs === source.mtime && st.size > source.size))) {
      source = { dir, mtime: st.mtimeMs, size: st.size };
    }
  }
  for (const name of await readdir(cliProjects).catch(() => [] as string[])) {
    const dir = join(cliProjects, name);
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!source || st.mtimeMs > source.mtime || (st.mtimeMs === source.mtime && st.size > source.size))) {
      source = { dir, mtime: st.mtimeMs, size: st.size };
    }
  }
  if (!source) return { synced: false };

  // Resolve target Desktop folder: reuse an existing Desktop session's folder/cwd if it already exists,
  // otherwise place under the task's working directory.
  const dbPath = join(desktopRoot, "workbuddy.db");
  let desktopCwd = opts.cwd?.trim() || opts.gatewayCwd?.trim() || "";
  let dbCwd = "";
  if (existsSync(dbPath)) {
    const ro = openSqlite(dbPath, true);
    if (ro) {
      try {
        const row = ro.prepare("SELECT cwd FROM sessions WHERE id = ? LIMIT 1").get(sessionId);
        if (typeof row?.cwd === "string" && row.cwd.trim()) dbCwd = row.cwd.trim();
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.readDesktopSessionCwd", err, { sessionId });
      } finally {
        ro.close();
      }
    }
  }

  const existingDesktopDir = await findWorkbuddyDesktopSessionDir(sessionId, home);
  let targetDir: string;
  if (dbCwd) {
    desktopCwd = dbCwd;
    targetDir = join(desktopRoot, "projects", workbuddyProjectDirName(dbCwd));
  } else if (existingDesktopDir) {
    targetDir = existingDesktopDir;
  } else {
    const effectiveCwd = desktopCwd || home;
    desktopCwd = effectiveCwd;
    targetDir = join(desktopRoot, "projects", workbuddyProjectDirName(effectiveCwd));
  }

  const targetJsonl = join(targetDir, `${sessionId}.jsonl`);
  const targetStat = await stat(targetJsonl).catch(() => null);
  let copied = false;
  if (!targetStat?.isFile() || targetStat.size !== source.size || source.mtime > targetStat.mtimeMs + 1) {
    await mkdir(targetDir, { recursive: true });
    const subFrom = join(source.dir, sessionId);
    if (existsSync(subFrom)) {
      await cp(subFrom, join(targetDir, sessionId), { recursive: true, force: true }).catch(() => {});
    }
    for (const entry of [`${sessionId}.meta.json`, `${sessionId}.jsonl`]) {
      const from = join(source.dir, entry);
      if (existsSync(from)) await atomicCopyFile(from, join(targetDir, entry));
    }
    desktopSessionCache.delete(home);
    copied = true;
  }

  // Upsert metadata in `~/.workbuddy/workbuddy.db` so WorkBuddy Desktop sidebar shows the session immediately.
  let dbUpdated = false;
  const dbStatus = opts.status === "running" ? "running" : "completed";
  if (existsSync(dbPath)) {
    const db = openSqlite(dbPath, false);
    if (db) {
      try {
        const hasSessions = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sessions'").get();
        if (hasSessions) {
          const now = Date.now();
          const cleanTitle = (opts.title ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
          const existing = db.prepare("SELECT id, title, status FROM sessions WHERE id = ? LIMIT 1").get(sessionId);
          if (existing) {
            const existingTitle = typeof existing.title === "string" ? existing.title.trim() : "";
            const existingStatus = typeof existing.status === "string" ? existing.status.trim() : "";
            if (!copied && existingStatus === dbStatus && (existingTitle || !cleanTitle)) {
              // Nothing changed during an in-progress live sync tick: avoid redundant SQLite writes.
            } else if (!existingTitle && cleanTitle) {
              db.prepare("UPDATE sessions SET updated_at = ?, last_activity_at = ?, status = ?, title = ? WHERE id = ?").run(
                now,
                now,
                dbStatus,
                cleanTitle,
                sessionId,
              );
              dbUpdated = true;
            } else {
              db.prepare("UPDATE sessions SET updated_at = ?, last_activity_at = ?, status = ? WHERE id = ?").run(
                now,
                now,
                dbStatus,
                sessionId,
              );
              dbUpdated = true;
            }
          } else {
            const userRow = db
              .prepare("SELECT user_id FROM sessions WHERE user_id IS NOT NULL AND user_id != '' ORDER BY updated_at DESC LIMIT 1")
              .get();
            const userId = typeof userRow?.user_id === "string" ? userRow.user_id.trim() : "";
            if (userId) {
              const colRows = db.prepare("PRAGMA table_info(sessions)").all();
              const cols = new Set(colRows.map((r) => String(r.name ?? "")));
              const values: Record<string, unknown> = {
                id: sessionId,
                cwd: desktopCwd || home,
                user_id: userId,
                title: cleanTitle || "Memento 会话",
                status: dbStatus,
                created_at: now,
                updated_at: now,
                last_activity_at: now,
                is_playground: 0,
                source_mode: "working",
                mode: "craft",
                permission_mode: "bypassPermissions",
                transport: "local",
                unread: 0,
              };
              const usedCols = Object.keys(values).filter((c) => cols.has(c));
              if (usedCols.includes("id") && usedCols.includes("cwd") && usedCols.includes("user_id")) {
                const placeholders = usedCols.map(() => "?").join(", ");
                db.prepare(`INSERT OR IGNORE INTO sessions (${usedCols.join(", ")}) VALUES (${placeholders})`).run(
                  ...usedCols.map((c) => values[c]),
                );
                dbUpdated = true;
              }
            }
          }
          const hasWorkspaces = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='workspaces'").get();
          if (hasWorkspaces && desktopCwd) {
            db.prepare("INSERT OR IGNORE INTO workspaces (path, last_opened_at) VALUES (?, ?)").run(desktopCwd, now);
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.syncDesktopDb", err, { sessionId });
      } finally {
        db.close();
      }
    }
  }

  return { synced: copied || dbUpdated, targetPath: targetJsonl, dbUpdated };
}

/**
 * Cancels an active session on WorkBuddy gateway.
 * Directly called by daemon upon task cancellation so that abort doesn't depend on a dying child process.
 */
export async function cancelWorkbuddySession(sessionId: string, home = homeDir(), file = workbuddyGatewayFile(home)): Promise<boolean> {
  // Without an id there is nothing to name: an empty cancel could hit the device's other WorkBuddy tasks.
  if (!sessionId) return false;
  try {
    const managed = await readGatewayFile(file);
    let endpoint = "";
    let authHeaders: Record<string, string> = {};
    if (managed && (await gatewayHealthy(managed))) {
      endpoint = managed.endpoint;
      authHeaders = workbuddyGatewayHeaders(managed.password);
    } else {
      const native = await discoverWorkbuddyGateway(home);
      if (native) {
        endpoint = native.endpoint;
      }
    }
    if (!endpoint) return false;

    // Connect to obtain connectionId (WorkBuddy ACP requires Accept header)
    const connRes = await fetch(`${endpoint}/api/v1/acp/connect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...authHeaders,
      },
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    const connData = (await connRes?.json().catch(() => null)) as { connectionId?: string } | null;
    const connId = connData?.connectionId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...authHeaders,
      ...(connId ? { "acp-connection-id": connId } : {}),
    };

    // WorkBuddy ACP protocol requires initialize handshake on new connections before accepting RPCs
    await fetch(`${endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" },
          clientCapabilities: {},
        },
      }),
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);

    const res = await fetch(`${endpoint}/api/v1/acp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);

    return !!res?.ok;
  } catch {
    return false;
  }
}
