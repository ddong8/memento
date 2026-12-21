import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, findExecutable } from "../exec-env.js";
import { pidAlive } from "./paths.js";

const runnerAsset = () =>
  process.env.MEMENTO_WORKBUDDY_RUNNER || fileURLToPath(new URL("../../assets/workbuddy_cli.mjs", import.meta.url));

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
