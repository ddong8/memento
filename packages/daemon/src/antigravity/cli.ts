import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { homeDir, mementoDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, findExecutable, withAgySilentEnv } from "../exec-env.js";

/**
 * Antigravity tasks go through memento's runner (assets/agy_cli.mjs, run on the
 * desktop app's Electron as Node) that talks to the running app's language
 * server, so they work in the app's own conversations (~/.gemini/antigravity),
 * the ones memento collects and resumes. Google's agy CLI keeps its
 * conversations apart (~/.gemini/antigravity-cli) and can't resume the app's,
 * so it is only the fallback.
 */
/** Where the runner ships: next to the daemon's code, or MEMENTO_AGY_RUNNER (bundled apps). */
const runnerAsset = () => process.env.MEMENTO_AGY_RUNNER || fileURLToPath(new URL("../../assets/agy_cli.mjs", import.meta.url));
const acpRunnerAsset = () => process.env.MEMENTO_AGY_ACP_RUNNER || fileURLToPath(new URL("../../assets/agy_acp.mjs", import.meta.url));

/**
 * Memento's Antigravity ACP runner (assets/agy_acp.mjs), copied to `~/.memento/runners` so a child
 * process can run it even when the packaged app sits inside app.asar. Rewritten when it changes.
 */
export async function agyAcpRunner(home = homeDir()): Promise<string> {
  const target = join(mementoDir(home), "runners", "agy_acp.mjs");
  const source = await readFile(acpRunnerAsset(), "utf8");
  if ((await readFile(target, "utf8").catch(() => "")) !== source) {
    await mkdir(join(mementoDir(home), "runners"), { recursive: true });
    await writeIfChanged(target, source, 0o755);
  }
  return target;
}

const acpSupportCache = new Map<string, boolean>();

export function resetAgyAcpSupportCache(): void {
  acpSupportCache.clear();
}

/**
 * Whether Google's official `agy` binary supports `agy acp --stdio` (Agent Client Protocol).
 * Cached per binary path + mtime so the fast `--help` check runs once per installed version.
 */
export async function officialAgySupportsAcp(cli: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  let cacheKey = cli;
  try {
    const st = statSync(cli);
    cacheKey = `${cli}@${st.mtimeMs}:${st.size}`;
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.statCli", err, { cli });
  }
  const hit = acpSupportCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const supported = await new Promise<boolean>((resolve) => {
    const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cli);
    const opts = { env: withAgySilentEnv(env ?? process.env), timeout: 4000, windowsHide: true, maxBuffer: 512 * 1024 };
    const cb = (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
      if (err) {
        resolve(false);
        return;
      }
      const text = `${String(stdout ?? "")}\n${String(stderr ?? "")}`;
      resolve(/Agent Client Protocol|Usage:\s*agy\s+acp/i.test(text));
    };
    if (viaShell) {
      execFile("cmd.exe", ["/d", "/s", "/c", `"${cli}" acp --help`], opts, cb);
    } else {
      execFile(cli, ["acp", "--help"], opts, cb);
    }
  });

  acpSupportCache.set(cacheKey, supported);
  return supported;
}

/** An `agy` on PATH that memento wrote (for the Python runner or this one), not Google's CLI. */
const OUR_WRAPPER = /agy_cli\.(py|mjs)/;

/** Writes `text` to `path` unless it already holds exactly that; whole file or nothing. */
async function writeIfChanged(path: string, text: string, mode?: number): Promise<void> {
  if ((await readFile(path, "utf8").catch(() => "")) === text) return;
  // A task starting meanwhile must not run half a file
  await writeFile(`${path}.tmp`, text);
  if (mode !== undefined && process.platform !== "win32") await chmod(`${path}.tmp`, mode);
  await rename(`${path}.tmp`, path);
}

/** `agy` for running the runner by hand: on this app's Electron as Node, or on a `node` on PATH. */
function agyWrapper(home: string, script: string, exe = process.execPath): { path: string; text: string } {
  if (process.platform === "win32") {
    return {
      path: join(home, "AppData", "Local", "agy", "bin", "agy.cmd"),
      text:
        `@echo off\r\nrem memento's Antigravity runner (rewritten by Memento)\r\nsetlocal\r\n` +
        `if not exist "${exe}" goto node\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exe}" "${script}" %*\r\nexit /b %ERRORLEVEL%\r\n` +
        `:node\r\nnode "${script}" %*\r\n`,
    };
  }
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return {
    path: join(home, ".local", "bin", "agy"),
    text:
      `#!/bin/sh\n# memento's Antigravity runner (rewritten by Memento)\n` +
      `if [ -x ${q(exe)} ]; then ELECTRON_RUN_AS_NODE=1 exec ${q(exe)} ${q(script)} "$@"; fi\n` +
      `exec node ${q(script)} "$@"\n`,
  };
}

/** The execution PATH's directories, where an `agy` memento wrote may sit or be linked from. */
async function executionPathDirs(): Promise<string[]> {
  const env = await executionEnvironment();
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return (env[key] ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
}

/**
 * Other `agy` wrappers memento wrote, resolved through links: older apps also put
 * one in ~/.gemini/antigravity/bin (Homebrew's bin and the app's own bin link
 * there), and it ran the Python runner, which is gone now.
 */
async function olderWrappers(home: string, dirs: string[]): Promise<string[]> {
  const names = process.platform === "win32" ? ["agy.cmd", "agy.bat"] : ["agy"];
  const found = new Set<string>();
  for (const dir of [join(home, ".gemini", "antigravity", "bin"), ...dirs]) {
    for (const name of names) {
      try {
        const file = await realpath(join(dir, name));
        const info = await stat(file);
        // Google's agy is a binary of many MB; ours is a few lines
        if (info.isFile() && info.size < 64 * 1024 && OUR_WRAPPER.test(await readFile(file, "utf8"))) found.add(file);
      } catch (err) {
        logDaemonDiagIfUnexpected("antigravity.probeWrapper", err);
      }
    }
  }
  return [...found];
}

/** Google's install script running now, so the runner's wrapper isn't written back where it installs. */
let officialInstalling: Promise<string | undefined> | undefined;
let officialInstallTriedAt = 0;

/**
 * Installs ~/.gemini/antigravity/bin/agy_cli.mjs (rewritten whenever it differs
 * from the shipped one, the Python runner it replaces removed) and an `agy`
 * wrapper on PATH, kept pointing at this app, as is every other `agy` memento
 * wrote (searched for in `pathDirs`, by default the execution PATH when `home`
 * is this user's); the script's path, or undefined when it couldn't be written.
 */
export async function ensureAgyCliInstalled(home = homeDir(), pathDirs?: string[]): Promise<string | undefined> {
  const dir = join(home, ".gemini", "antigravity", "bin");
  const script = join(dir, "agy_cli.mjs");
  try {
    await mkdir(dir, { recursive: true });
    await writeIfChanged(script, await readFile(runnerAsset(), "utf8"), 0o755);
  } catch {
    if (!existsSync(script)) return undefined;
  }
  await unlink(join(dir, "agy_cli.py")).catch(() => {});
  // What Python left of the runner it compiled
  const pycache = join(dir, "__pycache__");
  for (const f of await readdir(pycache).catch(() => [])) {
    if (/^agy_cli\..*\.pyc$/.test(f)) await unlink(join(pycache, f)).catch(() => {});
  }
  await rmdir(pycache).catch(() => {}); // only once empty
  try {
    const wrapper = agyWrapper(home, script);
    await mkdir(join(wrapper.path, ".."), { recursive: true });
    // Google's CLI may own `agy`: only a missing one or ours is (re)written, and none while its installer
    // runs (it stops when anything sits there; ensureOfficialAgyCli moved ours out of its way)
    const current = await readFile(wrapper.path, "utf8").catch(() => undefined);
    if (!officialInstalling && (current === undefined || OUR_WRAPPER.test(current))) await writeIfChanged(wrapper.path, wrapper.text, 0o755);
    const own = await realpath(wrapper.path).catch(() => wrapper.path);
    const dirs = pathDirs ?? (home === homeDir() ? await executionPathDirs() : []);
    for (const older of await olderWrappers(home, dirs)) {
      // In place, so the links to it run the new runner too
      if (older !== own) await writeIfChanged(older, wrapper.text, 0o755).catch(() => {});
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("antigravity.installWrapper", err);
  }
  return script;
}

/**
 * What runs an Antigravity task: the runner itself (a .mjs the task runner
 * starts on this app's Electron as Node), not the first `agy` on PATH, since
 * Google's agy CLI installs to the same folders (on Windows its agy.exe sits
 * beside our agy.cmd and wins). Google's CLI or agentapi only when the runner
 * couldn't be written.
 */
export async function antigravityExecutable(home = homeDir()): Promise<string | undefined> {
  return (await ensureAgyCliInstalled(home)) ?? findExecutable(["agy", "agentapi"]);
}

/** Whether `file` is (or links to) an `agy` wrapper memento wrote, not Google's CLI. */
function isOurWrapper(file: string): boolean {
  try {
    const real = realpathSync(file);
    return statSync(real).size < 64 * 1024 && OUR_WRAPPER.test(readFileSync(real, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Google's own Antigravity CLI (`agy`, installed to ~/.local/bin by its install script), for tasks on a
 * machine where the Antigravity app isn't running, such as a server without a desktop; passes over the
 * `agy` wrappers memento writes. Undefined when it isn't installed.
 */
export async function officialAgyCli(home = homeDir(), env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const e = { ...(env ?? (await executionEnvironment())) };
  const key = Object.keys(e).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const sep = process.platform === "win32" ? ";" : ":";
  // A service's PATH often lacks the installer's folder (install.ps1 puts agy.exe in %LOCALAPPDATA%\agy\bin)
  const installDirs =
    process.platform === "win32"
      ? [join(e.LOCALAPPDATA || join(home, "AppData", "Local"), "agy", "bin"), join(home, ".local", "bin")]
      : [join(home, ".local", "bin")];
  e[key] = [e[key] ?? "", ...installDirs].filter(Boolean).join(sep);
  return findExecutable(process.platform === "win32" ? ["agy.exe"] : ["agy"], e, isOurWrapper);
}

async function unlinkIfOurs(path: string): Promise<void> {
  if (existsSync(path) && isOurWrapper(path)) await unlink(path).catch(() => {});
}

/**
 * Google's agy CLI, installed with its official script when it's missing (at most every 30 minutes).
 * Antigravity's sign-in is shared by the app and the CLI on one machine (docs/install: "Signing in on
 * one local surface shares your credentials"), so on a desktop where the app is signed in the CLI runs
 * without asking. On macOS and Linux the script stops when anything sits at ~/.local/bin/agy, so the
 * runner's wrapper there (only for running `agy` by hand) makes way for it.
 */
export async function ensureOfficialAgyCli(home = homeDir()): Promise<string | undefined> {
  const found = await officialAgyCli(home);
  if (found) return found;
  if (officialInstalling) return officialInstalling;
  if (Date.now() - officialInstallTriedAt < 30 * 60_000) return undefined;
  officialInstallTriedAt = Date.now();
  officialInstalling = (async () => {
    try {
      const env = await executionEnvironment();
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        if (process.platform === "win32") {
          execFile(
            "powershell",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
            { env, timeout: 300_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            done,
          );
          return;
        }
        const target = join(home, ".local", "bin", "agy");
        unlinkIfOurs(target).finally(() =>
          execFile("/bin/bash", ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"], { env: { ...env, HOME: home }, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 }, done),
        );
      });
      return await officialAgyCli(home);
    } catch {
      return undefined;
    } finally {
      officialInstalling = undefined;
    }
  })();
  return officialInstalling;
}

/**
 * Whether the app's language server turned a call down for want of its CSRF token. Antigravity 2.34's
 * desktop app (its language server in hub mode) hands the token only to the processes it starts itself
 * (over the host bridge, no --csrf_token argument, an empty csrfToken in its page), so another program's
 * agentapi calls fail with "missing CSRF token"; Google's CLI is the way in then.
 */
export function isAppAuthRejection(text: string): boolean {
  return /missing CSRF token|invalid CSRF token|code = Unauthenticated/i.test(text);
}
