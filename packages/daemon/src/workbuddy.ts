import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { homeDir, mementoDir } from "./config.js";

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
  } catch {
    // WorkBuddy tasks will report if the runner is missing.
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
        if (typeof lgData.port === "number" && lgData.port > 0) {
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
      } catch {
        // fallback to sessions dir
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

    for (const item of sorted) {
      try {
        const data = JSON.parse(await readFile(item.path, "utf8")) as {
          endpoint?: string;
          pid?: number;
          version?: string;
        };
        if (!data.endpoint) continue;
        const res = await fetch(`${data.endpoint}/api/v1/health`, {
          signal: AbortSignal.timeout(1200),
        }).catch(() => null);
        if (res) {
          return {
            endpoint: data.endpoint,
            ...(typeof data.pid === "number" ? { pid: data.pid } : {}),
            ...(typeof data.version === "string" ? { version: data.version } : {}),
          };
        }
      } catch {
        // try next session file
      }
    }
  } catch {
    // no sessions directory
  }
  return null;
}

/** Checks whether WorkBuddy desktop app or `~/.workbuddy` is present on this machine. */
export function isWorkbuddyInstalled(home = homeDir()): boolean {
  if (existsSync(join(home, ".workbuddy")) || existsSync(join(home, ".codebuddy"))) return true;
  if (
    process.platform === "darwin" &&
    (existsSync("/Applications/WorkBuddy.app") || existsSync(join(home, "Applications", "WorkBuddy.app")))
  ) {
    return true;
  }
  if (
    process.platform === "win32" &&
    (existsSync(join(home, "AppData", "Local", "Programs", "WorkBuddy")) ||
      existsSync(join(home, "AppData", "Roaming", "WorkBuddy")) ||
      existsSync("C:\\Program Files\\WorkBuddy") ||
      existsSync("C:\\Program Files (x86)\\WorkBuddy") ||
      existsSync("D:\\Program Files\\WorkBuddy"))
  ) {
    return true;
  }
  if (
    process.platform === "linux" &&
    (existsSync("/opt/WorkBuddy") ||
      existsSync("/opt/workbuddy") ||
      existsSync("/usr/share/workbuddy") ||
      existsSync(join(home, ".local", "share", "WorkBuddy")))
  ) {
    return true;
  }
  return false;
}

// ── WorkBuddy ≥ 5.8: memento's own gateway on the CLI the app bundles ─────

const LITE_CLI = ["app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"];

export interface WorkbuddyLiteCli {
  /** Node runtime to run it with: the one WorkBuddy installs for its CLI, else `node` on PATH. */
  node: string;
  /** `.../cli/dist/codebuddy-lite-wb.mjs` */
  entry: string;
}

/** WorkBuddy's app resources directories (the one holding `app.asar`), most likely first. */
export function workbuddyResourceDirs(home = homeDir(), env: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  if (platform === "darwin") {
    return ["/Applications/WorkBuddy.app/Contents/Resources", join(home, "Applications", "WorkBuddy.app", "Contents", "Resources")];
  }
  const installs =
    platform === "win32"
      ? [
          join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Programs", "WorkBuddy"),
          join(env.ProgramFiles ?? "C:\\Program Files", "WorkBuddy"),
          join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "WorkBuddy"),
          "D:\\Program Files\\WorkBuddy",
          join(env.APPDATA ?? join(home, "AppData", "Roaming"), "WorkBuddy"),
        ]
      : ["/opt/WorkBuddy", "/opt/workbuddy", "/usr/lib/workbuddy", join(home, ".local", "share", "WorkBuddy")];
  return installs.map((d) => join(d, "resources"));
}

/** The Node runtime WorkBuddy downloads for its CLI (`~/.workbuddy/binaries/node/versions/<current>`). */
export function workbuddyBundledNode(home = homeDir(), platform = process.platform): string | null {
  const versions = join(home, ".workbuddy", "binaries", "node", "versions");
  let names: string[] = [];
  try {
    const current = readFileSync(join(versions, "current"), "utf8").trim();
    if (current) names.push(current);
  } catch {
    // no pointer file: fall back to whatever versions are there, newest name first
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

/** WorkBuddy ≥ 5.8's bundled CLI, if this machine has one. */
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
    return realpathSync(dir);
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
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const endpoint = /Endpoint\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(plain)?.[1];
  const password = /Password\s+(\S+)/.exec(plain)?.[1];
  return endpoint && password ? { endpoint, password } : null;
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
  } catch {
    // none yet
  }
  return null;
}

async function writeGatewayFile(file: string, gw: MementoWorkbuddyGateway): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(gw), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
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
  const fd = openSync(logPath, "w", 0o600);
  let pid: number | undefined;
  try {
    const child = spawn(cli.node, [cli.entry, "--serve", "--host", "127.0.0.1"], {
      // Config, sessions and login stay shared; only the directory sessions run in differs.
      cwd: cwd ?? dir,
      env: workbuddyGatewayEnv(dir, credentials),
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    // A failed spawn (no pid) is reported below; without a listener its error event would crash the daemon.
    child.on("error", () => {});
    child.unref();
    pid = child.pid;
  } finally {
    closeSync(fd);
  }
  if (!pid) throw new Error("WorkBuddy gateway did not start");

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const banner = parseGatewayBanner(await readFile(logPath, "utf8").catch(() => ""));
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
  } catch {
    // already gone
  }
  throw new Error(`WorkBuddy gateway did not come up (see ${logPath})`);
}

/** The process's command line ("" when it is gone or can't be read). */
function processCommandLine(pid: number): Promise<string> {
  return new Promise((resolve) => {
    const done = (err: Error | null, out: string | Buffer) => resolve(err ? "" : String(out).trim());
    if (process.platform === "win32") {
      execFile(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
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
  if (!cmd.includes("--serve") || !cmd.includes(gw.entry ?? cli.entry)) return true;
  try {
    process.kill(gw.pid, "SIGTERM");
  } catch {
    return !pidAlive(gw.pid);
  }
  for (let i = 0; i < 10 && pidAlive(gw.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (pidAlive(gw.pid)) {
    try {
      process.kill(gw.pid, "SIGKILL");
    } catch {
      // already stopped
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
  const cli = options.cli === undefined ? findWorkbuddyLiteCli(home) : options.cli;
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
  const entry = gw.entry ?? findWorkbuddyLiteCli(home)?.entry;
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
  const cli = options.cli === undefined ? findWorkbuddyLiteCli(home) : options.cli;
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

async function atomicCopyFile(from: string, to: string): Promise<void> {
  const data = await readFile(from);
  const tmp = `${to}.memento-${process.pid}-${Date.now()}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, to);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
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

/** Synchronous check whether `~/.workbuddy/projects` already holds `<sessionId>.jsonl` (used by watcher to avoid duplicate uploads). */
export function hasWorkbuddyDesktopSession(sessionId: string, home = homeDir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const projects = join(home, ".workbuddy", "projects");
  try {
    for (const name of readdirSync(projects)) {
      if (existsSync(join(projects, name, `${sessionId}.jsonl`))) return true;
    }
  } catch {
    // no desktop projects dir
  }
  return false;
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
      } catch {
        // table may differ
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
  if (!targetStat?.isFile() || targetStat.size !== source.size || source.mtime > targetStat.mtimeMs) {
    await mkdir(targetDir, { recursive: true });
    const subFrom = join(source.dir, sessionId);
    if (existsSync(subFrom)) {
      await cp(subFrom, join(targetDir, sessionId), { recursive: true, force: true }).catch(() => {});
    }
    for (const entry of [`${sessionId}.meta.json`, `${sessionId}.jsonl`]) {
      const from = join(source.dir, entry);
      if (existsSync(from)) await atomicCopyFile(from, join(targetDir, entry));
    }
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
      } catch {
        // non-fatal: desktop file sync already succeeded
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
