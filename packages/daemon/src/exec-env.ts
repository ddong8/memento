import { execFile, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { homeDir } from "./config.js";
import { workbuddyBundledNode } from "./workbuddy.js";

/** Keys a GUI-launched daemon doesn't inherit from the login shell but agents need. */
const SHELL_KEYS = new Set([
  "DASHSCOPE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  // Google's agy CLI: its Gemini endpoint and gcloud credentials
  "GOOGLE_GEMINI_BASE_URL",
  "AGY_ADC_AUTH",
  "DEEPSEEK_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
]);

/** What Claude Code sets for the commands it runs (2.1.311), naming its own session. */
export const CLAUDE_HOST_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "AI_AGENT",
];

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `export KEY="value"` lines from shell rc files, for the keys agents need. */
export function parseShellExports(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.includes(";")) value = value.slice(0, value.indexOf(";")).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1).trim();
    }
    if (SHELL_KEYS.has(key) && value && !(key in out)) out[key] = value;
  }
  return out;
}

const PATH_MARKER_START = "__MEMENTO_PATH_START__";
const PATH_MARKER_END = "__MEMENTO_PATH_END__";

/** Extracts the PATH payload enclosed by boundary markers, ignoring any rc startup banners. */
export function extractMarkedPath(stdout: string): string | undefined {
  const start = stdout.lastIndexOf(PATH_MARKER_START);
  if (start < 0) return undefined;
  const end = stdout.indexOf(PATH_MARKER_END, start + PATH_MARKER_START.length);
  if (end < 0) return undefined;
  const value = stdout.slice(start + PATH_MARKER_START.length, end).trim();
  return value || undefined;
}

/**
 * Prepends unique directories from `additions` ahead of `base` while preserving `additions`'s
 * priority order (highest priority first).
 */
export function prependPathDirs(
  base: string[],
  additions: string[],
  opts?: { caseInsensitive?: boolean; filter?: (dir: string) => boolean },
): string[] {
  const ci = opts?.caseInsensitive ?? false;
  const norm = (p: string) => (ci ? p.toLowerCase() : p);
  const existing = new Set(base.map(norm));
  const prefix: string[] = [];
  for (const raw of additions) {
    const dir = raw.trim();
    if (!dir) continue;
    const key = norm(dir);
    if (existing.has(key)) continue;
    if (opts?.filter && !opts.filter(dir)) continue;
    existing.add(key);
    prefix.push(dir);
  }
  return [...prefix, ...base];
}

function loginShellPath(): Promise<string | undefined> {
  const shell = process.env.SHELL || (existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh");
  const cmd = `printf '%s%s%s' '${PATH_MARKER_START}' "$PATH" '${PATH_MARKER_END}'`;
  return new Promise((resolve) => {
    execFile(shell, ["-ilc", cmd], { timeout: 1500 }, (err, stdout) => {
      if (err) return resolve(undefined);
      const text = String(stdout ?? "");
      resolve(extractMarkedPath(text));
    });
  });
}

const ENV_CACHE_TTL_MS = 2 * 60_000;
let cachedEnv: NodeJS.ProcessEnv | undefined;
let cachedEnvAt = 0;

/** Drop the cached execution environment so newly installed tools/wrappers on PATH are found immediately. */
export function resetExecutionEnvironmentCache(): void {
  cachedEnv = undefined;
  cachedEnvAt = 0;
}

/** Expand Windows `%VAR%` placeholders using `env` (case-insensitive key lookup). */
function expandWinEnvVars(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(/%([^%]+)%/g, (full, key: string) => {
    const found = Object.entries(env).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    return found ?? full;
  });
}

/** Parse `reg query ... /v Path` output into individual directory entries, expanding `%VAR%` placeholders. */
export function parseWindowsRegistryPath(stdout: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    for (const entry of match[1].trim().split(";")) {
      const expanded = expandWinEnvVars(entry.trim(), env).replace(/^"+|"+$/g, "").trim();
      if (expanded) dirs.push(expanded);
    }
  }
  return dirs;
}

function queryWindowsRegistryPath(env: NodeJS.ProcessEnv): Promise<string[]> {
  const keys = [
    "HKCU\\Environment",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  ];
  return Promise.all(
    keys.map(
      (regKey) =>
        new Promise<string[]>((resolve) => {
          execFile(
            "reg",
            ["query", regKey, "/v", "Path"],
            { timeout: 1500, windowsHide: true, maxBuffer: 512 * 1024 },
            (err, stdout) => resolve(err ? [] : parseWindowsRegistryPath(String(stdout || ""), env)),
          );
        }),
    ),
  ).then((lists) => lists.flat());
}

/** Parse custom `prefix=...` from an `.npmrc` file (common on Windows when global npm packages are moved off C:). */
function readNpmrcPrefix(
  home: string,
  env: NodeJS.ProcessEnv,
  readFileText: (p: string) => string | undefined,
): string | undefined {
  const text = readFileText(`${home}\\.npmrc`);
  if (!text) return undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const match = /^prefix\s*=\s*(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    let val = match[1].trim().replace(/^["']|["']$/g, "").trim();
    if (!val) continue;
    val = expandWinEnvVars(val, env);
    if (val.startsWith("~/") || val.startsWith("~\\")) val = `${home}\\${val.slice(2)}`;
    return val.replace(/\//g, "\\").replace(/\\+$/, "");
  }
  return undefined;
}

/** Candidate Windows binary directories where agent CLIs (npm/pnpm/yarn/bun/volta/scoop/nvm/fnm/IDEs) install. */
export function windowsExtraPathDirs(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  deps?: {
    isDir?: (p: string) => boolean;
    readdir?: (p: string) => string[];
    readFileText?: (p: string) => string | undefined;
  },
): string[] {
  const checkDir = deps?.isDir ?? isDir;
  const listDir =
    deps?.readdir ??
    ((p: string) => {
      try {
        return readdirSync(p);
      } catch {
        return [];
      }
    });
  const readText =
    deps?.readFileText ??
    ((p: string) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    });

  const localAppData = env.LOCALAPPDATA || `${home}\\AppData\\Local`;
  const appData = env.APPDATA || `${home}\\AppData\\Roaming`;
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

  const candidates: string[] = [
    `${appData}\\npm`,
    ...(env.PNPM_HOME ? [env.PNPM_HOME] : []),
    `${localAppData}\\pnpm`,
    `${localAppData}\\Yarn\\bin`,
    `${home}\\.yarn\\bin`,
    `${home}\\.bun\\bin`,
    ...(env.VOLTA_HOME ? [`${env.VOLTA_HOME}\\bin`] : []),
    `${localAppData}\\Volta\\bin`,
    `${home}\\.volta\\bin`,
    ...(env.SCOOP ? [`${env.SCOOP}\\shims`] : []),
    `${home}\\scoop\\shims`,
    ...(env.ChocolateyInstall ? [`${env.ChocolateyInstall}\\bin`] : []),
    "C:\\ProgramData\\chocolatey\\bin",
    ...(env.NVM_SYMLINK ? [env.NVM_SYMLINK] : []),
    "C:\\nvm4w\\nodejs",
    `${programFiles}\\nodejs`,
    `${programFilesX86}\\nodejs`,
    `${localAppData}\\Programs\\node`,
    `${home}\\.local\\bin`,
    `${home}\\.claude\\local`,
    `${home}\\.claude\\local\\node_modules\\.bin`,
    `${localAppData}\\agy\\bin`,
    `${localAppData}\\workbuddy\\bin`,
    `${localAppData}\\Programs\\Antigravity\\bin`,
    `${localAppData}\\Programs\\Antigravity`,
    `${programFiles}\\Antigravity\\bin`,
    `${localAppData}\\Programs\\WorkBuddy`,
    `${localAppData}\\Programs\\cursor\\resources\\app\\bin`,
    `${localAppData}\\cursor-agent`,
    `${home}\\.cursor\\bin`,
    `${home}\\.opencode\\bin`,
    `${home}\\.kiro\\bin`,
    `${localAppData}\\Programs`,
    `${home}\\.gemini\\antigravity\\bin`,
    `${home}\\.antigravity\\bin`,
    `${home}\\.workbuddy\\bin`,
    `${home}\\.cargo\\bin`,
    `${home}\\go\\bin`,
    `${localAppData}\\fnm_multishells\\current\\bin`,
  ];

  const npmPrefix = readNpmrcPrefix(home, env, readText);
  if (npmPrefix) {
    candidates.unshift(npmPrefix, `${npmPrefix}\\bin`);
  }

  // nvm-windows & fnm versioned Node installs (global npm binaries sit right beside node.exe)
  for (const nvmRoot of [env.NVM_HOME, `${appData}\\nvm`].filter((d): d is string => Boolean(d))) {
    for (const entry of listDir(nvmRoot)) {
      candidates.push(`${nvmRoot}\\${entry}`);
    }
  }
  for (const fnmRoot of [`${appData}\\fnm\\node-versions`, `${localAppData}\\fnm\\node-versions`]) {
    for (const entry of listDir(fnmRoot)) {
      candidates.push(`${fnmRoot}\\${entry}\\installation`);
    }
  }
  for (const entry of listDir(`${localAppData}\\fnm_multishells`)) {
    if (entry !== "current") candidates.push(`${localAppData}\\fnm_multishells\\${entry}`);
  }

  // Claude Code VS Code extension bundles its native binary under ~/.vscode/extensions/anthropic.claude-code-*
  for (const ext of listDir(`${home}\\.vscode\\extensions`)) {
    if (ext.toLowerCase().startsWith("anthropic.claude-code-")) {
      candidates.push(`${home}\\.vscode\\extensions\\${ext}\\resources\\native-binary`);
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const clean = dir.trim().replace(/\\+$/, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    if (checkDir(clean)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

/**
 * The environment agent tasks run in. A daemon started by launchd or a desktop
 * app gets a minimal PATH and none of the user's shell exports, so this adds the
 * login shell's PATH, the usual tool directories and the API keys agents read.
 */
/**
 * A UTF-8 locale for tasks when the environment names none. An app started from Finder / launchd / systemd
 * has no LANG (a terminal sets it, the GUI session doesn't), and the commands and agents it runs then read
 * and write ASCII: Ruby's JSON.parse fails on any Chinese ("\xF0" on US-ASCII), Perl/sort/git quote it.
 * macOS spells it en_US.UTF-8; Linux's always-present one is C.UTF-8. A locale the user set is kept.
 */
export function utf8Locale(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  if (platform === "win32" || env.LC_ALL || env.LC_CTYPE || env.LANG) return {};
  return { LANG: platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };
}

export async function executionEnvironment(options?: { refresh?: boolean }): Promise<NodeJS.ProcessEnv> {
  if (!options?.refresh && cachedEnv && Date.now() - cachedEnvAt < ENV_CACHE_TTL_MS) return { ...cachedEnv };
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUNBUFFERED: "1" };
  // Dispatched tasks mustn't look like subagents of a dead Antigravity conversation.
  for (const k of ["ANTIGRAVITY_SOURCE_METADATA", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_TRAJECTORY_ID"]) {
    delete env[k];
  }
  // Nor like children of the Claude Code session whose shell started memento (it exports these to its tools):
  // a run would count as that session's child and take its client name.
  for (const k of CLAUDE_HOST_KEYS) delete env[k];
  const home = homeDir();

  if (process.platform === "darwin" || process.platform === "linux") {
    for (const rc of [".zshrc", ".bash_profile", ".bashrc", ".profile"]) {
      try {
        for (const [k, v] of Object.entries(parseShellExports(await readFile(posix.join(home, rc), "utf8")))) {
          if (env[k] === undefined) env[k] = v;
        }
      } catch {
        // no such rc file
      }
    }
    Object.assign(env, utf8Locale(env, process.platform));
    let parts = (env.PATH ?? "").split(":").filter(Boolean);
    const extra = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      `${home}/.local/bin`,
      `${home}/.claude/local`,
      `${home}/.claude/local/node_modules/.bin`,
      `${home}/.cargo/bin`,
      `${home}/go/bin`,
      `${home}/.bun/bin`,
      `${home}/.opencode/bin`,
      `${home}/.cursor/bin`,
      `${home}/.kiro/bin`,
      ...(process.platform === "darwin" ? [`${home}/Library/pnpm`] : [`${home}/.local/share/pnpm`]),
      `${home}/.npm-global/bin`,
      `${home}/.volta/bin`,
      `${home}/.fnm/current/bin`,
      `${home}/.asdf/shims`,
      `${home}/.gemini/antigravity/bin`,
      `${home}/.antigravity/antigravity/bin`,
      `${home}/.workbuddy/bin`,
      "/Applications/ChatGPT.app/Contents/Resources",
    ];
    for (const base of [`${home}/.nvm/versions/node`, `${home}/.asdf/installs/nodejs`]) {
      try {
        for (const d of readdirSync(base)) extra.push(`${base}/${d}/bin`);
      } catch {
        // not installed
      }
    }
    // Preserve priority order: login shell PATH first, then standard tool dirs (e.g. /opt/homebrew/bin), then inherited PATH.
    const shellPath = await loginShellPath();
    const preferred = [
      ...(shellPath ? shellPath.split(":") : []),
      ...extra,
    ];
    parts = prependPathDirs(parts, preferred, { filter: isDir });
    // Last resort for `node` (e.g. the WorkBuddy runner): the runtime WorkBuddy installs for its own CLI.
    const wbNode = workbuddyBundledNode(home);
    if (wbNode && !parts.includes(posix.dirname(wbNode))) parts.push(posix.dirname(wbNode));
    env.PATH = parts.join(":");
  } else if (process.platform === "win32") {
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
    let parts = (env[key] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const hasPart = (d: string) => parts.some((p) => p.toLowerCase() === d.toLowerCase());
    // GUI-launched Electron apps inherit a stale login-session PATH; merge fresh User/System Registry Path first.
    const regDirs = await queryWindowsRegistryPath(env);
    for (const d of regDirs) if (!hasPart(d) && isDir(d)) parts.push(d);
    const extra = windowsExtraPathDirs(home, env);
    parts = prependPathDirs(parts, extra, { caseInsensitive: true });
    // Last resort for `node` (e.g. the WorkBuddy runner): the runtime WorkBuddy installs for its own CLI.
    const wbNode = workbuddyBundledNode(home);
    const wbNodeDir = wbNode ? win32.dirname(wbNode) : undefined;
    if (wbNodeDir && !hasPart(wbNodeDir)) parts.push(wbNodeDir);
    env[key] = parts.join(";");
  }
  cachedEnv = env;
  cachedEnvAt = Date.now();
  return { ...env };
}

/** The first of `names` found on the execution PATH (and not refused by `skip`). */
export async function findExecutable(
  names: string[],
  env?: NodeJS.ProcessEnv,
  skip?: (file: string) => boolean,
  extraDirs?: string[],
): Promise<string | undefined> {
  const e = env ?? (await executionEnvironment());
  const isWin = process.platform === "win32";
  const pathKey = Object.keys(e).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const rawDirs = [...(extraDirs ?? []), ...(e[pathKey] ?? "").split(isWin ? ";" : ":")].filter(Boolean);
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const d of rawDirs) {
    const key = isWin ? d.toLowerCase() : d;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    dirs.push(d);
  }
  const exts = isWin ? [".exe", ".cmd", ".bat", ".ps1", ""] : [""];
  const sep = isWin ? "\\" : "/";
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const target = name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`;
        const file = `${dir}${sep}${target}`;
        try {
          if (statSync(file).isFile() && !skip?.(file)) {
            // Guard: WorkBuddy.exe is Tencent's Electron desktop GUI app, not a task CLI runner.
            const lowerFile = file.toLowerCase();
            if (
              target.toLowerCase() === "workbuddy.exe" ||
              lowerFile.endsWith("\\workbuddy.exe") ||
              lowerFile.endsWith("/workbuddy.exe")
            ) {
              continue;
            }
            return file;
          }
        } catch {
          // not here
        }
      }
    }
  }
  return undefined;
}

/**
 * A Python 3 for our .py runners: python3 off Windows; on Windows python or
 * the py launcher, passing over the Microsoft Store's python.exe placeholder
 * (it only opens the Store) unless Python from the Store is installed.
 */
export async function findPython(env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== "win32") return findExecutable(["python3", "python"], env);
  const inWindowsApps = (f: string) => /\\microsoft\\windowsapps\\[^\\]+$/i.test(f);
  const found = await findExecutable(["python", "py", "python3"], env, inWindowsApps);
  if (found) return found;
  const alias = await findExecutable(["python", "python3"], env);
  if (!alias) return undefined;
  try {
    if (readdirSync(win32.dirname(alias)).some((n) => n.startsWith("PythonSoftwareFoundation.Python."))) return alias;
  } catch {
    // no Store Python
  }
  return undefined;
}

/**
 * Environment patch for invoking Google's official `agy` CLI from background daemon probes/runners:
 * disables `agy.exe --bg-updater`, which on Windows 11 spawns a detached console grandchild that
 * launches `OpenConsole.exe` + `WindowsTerminal.exe` and flashes a black window every ~10 minutes.
 */
export function withAgySilentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
}

/**
 * Resolves `@openai/codex`'s Windows npm wrapper (`...\@openai\codex\bin\codex.js`) directly to its
 * native Rust binary (`codex.exe`). Running `codex.js` under Node spawns `codex.exe` with
 * `{ stdio: "inherit" }` and without `windowsHide: true`, which can flash a console window when
 * launched from a console-less Electron/GUI daemon host.
 */
export function resolveWindowsNativeCodexBinary(
  jsScriptPath: string,
  options: { exists?: (path: string) => boolean; arch?: string } = {},
): string | undefined {
  const norm = win32.normalize(jsScriptPath.replaceAll("/", "\\"));
  if (!/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(norm)) return undefined;
  const exists = options.exists ?? existsSync;
  const arch = options.arch ?? process.arch;
  const pkgName = arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const pkgRoot = win32.dirname(win32.dirname(norm)); // ...\node_modules\@openai\codex
  const candidates = [
    win32.join(pkgRoot, "node_modules", "@openai", pkgName, "vendor", triple, "bin", "codex.exe"),
    win32.join(win32.dirname(pkgRoot), pkgName, "vendor", triple, "bin", "codex.exe"),
    win32.join(pkgRoot, "vendor", triple, "bin", "codex.exe"),
  ];
  return candidates.find((p) => exists(p));
}

export interface ResolvedExecution {
  executable: string;
  args: string[];
}

/**
 * How to start `exe` on this OS. On Windows a batch wrapper can't be spawned
 * directly, so an npm (node) or python wrapper is resolved to the script it
 * runs, and any other batch file goes through `%COMSPEC% /d /c call`.
 */
export async function prepareCommand(
  exe: string,
  args: string[],
  options: {
    isWindows?: boolean;
    comSpec?: string;
    readText?: (path: string) => Promise<string | undefined>;
    exists?: (path: string) => boolean;
    python?: string;
    arch?: string;
  } = {},
): Promise<ResolvedExecution> {
  const isWindows = options.isWindows ?? process.platform === "win32";
  const python = async () => options.python ?? (await findPython()) ?? (isWindows ? "python" : "python3");
  const exists = options.exists ?? existsSync;
  const lower = exe.toLowerCase();
  // Not left to the shebang: the script may have lost its exec bit, and Windows has none.
  if (lower.endsWith(".py")) return { executable: await python(), args: [exe, ...args] };
  if (!isWindows) return { executable: exe, args };
  if (lower.endsWith(".mjs") || lower.endsWith(".js") || lower.endsWith(".cjs")) {
    const nativeCodex = resolveWindowsNativeCodexBinary(exe, { exists, arch: options.arch });
    if (nativeCodex) return { executable: nativeCodex, args };
    return { executable: "node", args: [exe, ...args] };
  }
  if (lower.endsWith(".ps1")) {
    return {
      executable: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", exe, ...args],
    };
  }
  if (!lower.endsWith(".cmd") && !lower.endsWith(".bat")) return { executable: exe, args };

  const readText = options.readText ?? ((p: string) => readFile(p, "utf8").catch(() => undefined));
  try {
    if (exists(exe)) {
      const content = (await readText(exe)) ?? "";
      const dir = win32.dirname(exe);
      const node = /["']?%(?:~)?dp0%?[\\/]([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content);
      if (node) {
        const js = win32.normalize(win32.join(dir, node[1]!.replaceAll("/", "\\")));
        if (exists(js)) {
          const nativeCodex = resolveWindowsNativeCodexBinary(js, { exists, arch: options.arch });
          if (nativeCodex) return { executable: nativeCodex, args };
          const localNode = win32.join(dir, "node.exe");
          return { executable: exists(localNode) ? localNode : "node", args: [js, ...args] };
        }
      }
      const py = /python(?:\.exe)?\s+["']?([^"\r\n']+\.py)["']?/.exec(content);
      if (py && exists(py[1]!)) return { executable: await python(), args: [py[1]!, ...args] };
      const mjs = /node(?:\.exe)?\s+["']?([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content);
      if (mjs && exists(mjs[1]!)) {
        const nativeCodex = resolveWindowsNativeCodexBinary(mjs[1]!, { exists, arch: options.arch });
        if (nativeCodex) return { executable: nativeCodex, args };
        return { executable: "node", args: [mjs[1]!, ...args] };
      }
    }
  } catch {
    // fall through to cmd
  }
  const comSpec = options.comSpec ?? process.env.COMSPEC ?? "cmd.exe";
  return { executable: comSpec, args: ["/d", "/c", "call", exe, ...args] };
}

export interface ShellInvocation {
  exe: string;
  args: string[];
  /** Windows: hand the args to the process as written (cmd.exe does its own parsing, Node's quoting breaks it). */
  verbatim?: boolean;
}

/** Starts with an interpreter of its own: `powershell -Command "…"`, `pwsh …`, `cmd /c …` (also quoted full paths). */
const OWN_INTERPRETER = /^\s*(?:"[^"]*[\\/])?(?:powershell|pwsh|cmd)(?:\.exe)?"?(?:\s|$)/i;
/** A `%NAME%` variable: cmd syntax, PowerShell would leave it as literal text. */
const CMD_VARIABLE = /%[A-Za-z_][A-Za-z0-9_()]*%/;

/**
 * How a shell task's command line is run. Unix: zsh (sh when there's none). Windows: PowerShell, except
 * commands that only work under cmd.exe:
 * - ones naming their own interpreter (`powershell -NoProfile -Command "$d = …"`): run inside PowerShell the
 *   outer one expands `$d` in the double quotes to nothing before the inner one sees it;
 * - cmd syntax (`findstr … %USERPROFILE%\x & dir …`): `&` is a parse error in Windows PowerShell and
 *   `%USERPROFILE%` stays literal. Taken as cmd when it uses `%NAME%` and no `$` at all.
 * cmd.exe gets the line untouched (`/s /c "<line>"`, verbatim), the way a person types it in a console.
 */
export function shellInvocation(command: string, platform: NodeJS.Platform = process.platform): ShellInvocation {
  if (platform !== "win32") {
    return { exe: existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh", args: ["-c", command] };
  }
  if (OWN_INTERPRETER.test(command) || (CMD_VARIABLE.test(command) && !command.includes("$"))) {
    return { exe: process.env.ComSpec || process.env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  }
  return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", command] };
}

/** Recursively collect all descendant PIDs of a process on Unix/macOS. */
export function getUnixDescendantPids(rootPid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-P", String(rootPid)], (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve([]);
        return;
      }
      const directChildren = stdout
        .trim()
        .split(/\s+/)
        .map((s) => parseInt(s, 10))
        .filter((n) => !isNaN(n) && n > 0);
      if (directChildren.length === 0) {
        resolve([]);
        return;
      }
      Promise.all(directChildren.map((p) => getUnixDescendantPids(p))).then((nested) => {
        const all = new Set<number>(directChildren);
        for (const sub of nested) {
          for (const sp of sub) all.add(sp);
        }
        resolve(Array.from(all));
      });
    });
  });
}

function collectDescendants(rootPid: number, parentToChildren: Map<number, number[]>): number[] {
  const result: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = parentToChildren.get(current) || [];
    for (const ch of children) {
      if (!seen.has(ch)) {
        seen.add(ch);
        result.push(ch);
        queue.push(ch);
      }
    }
  }
  return result;
}

let wmicUnavailable = false;

/** Recursively collect all descendant PIDs of a process on Windows using single-pass process query. */
export function getWindowsDescendantPids(rootPid: number): Promise<number[]> {
  if (!rootPid || rootPid <= 0) return Promise.resolve([]);
  const queryPowerShell = (resolve: (pids: number[]) => void) => {
    const psCmd = `Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId | ForEach-Object { "$($_.ParentProcessId) $($_.ProcessId)" }`;
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
      { windowsHide: true, timeout: 5000 },
      (psErr, psStdout) => {
        if (psErr || !psStdout) {
          resolve([]);
          return;
        }
        const map = new Map<number, number[]>();
        for (const line of psStdout.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[0] && parts[1]) {
            const ppid = parseInt(parts[0], 10);
            const pid = parseInt(parts[1], 10);
            if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
              const list = map.get(ppid) || [];
              list.push(pid);
              map.set(ppid, list);
            }
          }
        }
        resolve(collectDescendants(rootPid, map));
      },
    );
  };
  return new Promise((resolve) => {
    if (wmicUnavailable) {
      queryPowerShell(resolve);
      return;
    }
    // 1. Try wmic to get all (ProcessId, ParentProcessId) pairs in one shot
    execFile(
      "wmic",
      ["process", "get", "ProcessId,ParentProcessId"],
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (!err && stdout && stdout.includes("ParentProcessId")) {
          const map = new Map<number, number[]>();
          for (const line of stdout.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 2 && parts[0] && parts[1]) {
              const ppid = parseInt(parts[0], 10);
              const pid = parseInt(parts[1], 10);
              if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
                const list = map.get(ppid) || [];
                list.push(pid);
                map.set(ppid, list);
              }
            }
          }
          resolve(collectDescendants(rootPid, map));
          return;
        }
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          wmicUnavailable = true;
        }
        // 2. Fallback to PowerShell Get-CimInstance in one shot
        queryPowerShell(resolve);
      },
    );
  });
}

/** Stops a task and everything it started (shells, test runners, dev servers, agent sub-processes). */
export function killProcessTree(proc: ChildProcess | number | undefined): void {
  const pid = typeof proc === "number" ? proc : proc?.pid;
  if (!pid || pid <= 0) return;

  if (process.platform === "win32") {
    // Snapshot descendants BEFORE killing the parent (bounded so cancellation never stalls),
    // then terminate the tree with taskkill /F /T and never blindly re-kill stale PIDs later.
    const killNow = (descendants: number[]) => {
      execFile("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true }, () => {
        if (typeof proc === "object" && proc?.kill) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      });
      for (const d of descendants) {
        execFile("taskkill", ["/F", "/T", "/PID", String(d)], { windowsHide: true }, () => {});
      }
    };
    let settled = false;
    const guard = setTimeout(() => {
      if (settled) return;
      settled = true;
      killNow([]);
    }, 300);
    guard.unref?.();
    getWindowsDescendantPids(pid)
      .then((descendants) => {
        clearTimeout(guard);
        if (settled) return;
        settled = true;
        killNow(descendants);
      })
      .catch(() => {
        clearTimeout(guard);
        if (settled) return;
        settled = true;
        killNow([]);
      });
    return;
  }

  // Unix / macOS: graceful SIGTERM, then hard SIGKILL to the entire process tree. The tree is listed
  // before anything is signalled: once the parent dies its children are adopted by init and no longer
  // found under it (a `find` under a killed `zsh -c` lived on for 40 minutes holding the output pipe).
  const termParent = () => {
    if (typeof proc === "object" && proc?.exitCode === null && proc?.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
  };

  getUnixDescendantPids(pid)
    .then((descendants) => {
      for (const d of descendants) {
        try {
          process.kill(d, "SIGTERM");
        } catch {}
      }
      termParent();

      // 2. Schedule hard SIGKILL after 800ms to clean up any stubborn agents (Claude, Codex, Antigravity, build tools)
      const killTimer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
        if (typeof proc === "object" && proc?.kill) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
        for (const d of descendants) {
          try {
            process.kill(d, "SIGKILL");
          } catch {}
        }
        try {
          execFile("pkill", ["-9", "-P", String(pid)], () => {});
        } catch {}
      }, 800);
      killTimer.unref?.();
    })
    .catch(() => {
      termParent();
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
      if (typeof proc === "object" && proc?.kill) {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
      try {
        execFile("pkill", ["-9", "-P", String(pid)], () => {});
      } catch {}
    });
}

/** Puts the executable's own directory first on PATH, so `#!/usr/bin/env node` shebangs resolve. */
export function withExeDirOnPath(
  env: NodeJS.ProcessEnv,
  exe: string,
  opts?: { platform?: NodeJS.Platform; isDir?: (p: string) => boolean },
): NodeJS.ProcessEnv {
  const isWin = (opts?.platform ?? process.platform) === "win32";
  const checkDir = opts?.isDir ?? isDir;
  const dir = (isWin ? win32 : posix).dirname(exe);
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const sep = isWin ? ";" : ":";
  const parts = (env[key] ?? "").split(sep).filter(Boolean);
  const exists = isWin
    ? parts.some((p) => p.toLowerCase() === dir.toLowerCase())
    : parts.includes(dir);
  if (dir && dir !== "." && !exists && checkDir(dir)) env[key] = [dir, ...parts].join(sep);
  return env;
}
