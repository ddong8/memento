import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";

/**
 * A policy the company's IT puts on the computer (pushed by MDM / group policy), above what the
 * user can change in the app. One JSON file, readable by everyone, writable only by administrators:
 *
 *   macOS    /Library/Application Support/Memento/managed.json
 *   Windows  %ProgramData%\Memento\managed.json
 *   Linux    /etc/memento/managed.json
 *   (MEMENTO_MANAGED_CONFIG points somewhere else, for testing)
 *
 *   {
 *     "server_url": "https://memento.corp.example.com",  // connect here; the app can't switch away
 *     "remote_tasks": "agent",                           // all | agent | none (see below)
 *     "allowed_roots": ["~/work", "/srv/repos"]          // the only directories the server may reach
 *   }
 *
 * remote_tasks: what the server may start on this computer. "all" (default) runs agents and shell
 * commands; "agent" runs coding agents but no bare shell commands; "none" runs nothing.
 * allowed_roots: tasks run, and files are read, written or packed up for another device, only inside
 * these directories (and below). Empty / absent: anywhere the user can reach, as before.
 */
export interface ManagedPolicy {
  serverUrl?: string;
  remoteTasks: "all" | "agent" | "none";
  allowedRoots: string[];
  /** The file it came from, when there is one */
  source?: string;
}

const NONE: ManagedPolicy = { remoteTasks: "all", allowedRoots: [] };

export function managedPolicyPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.MEMENTO_MANAGED_CONFIG) return env.MEMENTO_MANAGED_CONFIG;
  if (platform === "darwin") return "/Library/Application Support/Memento/managed.json";
  if (platform === "win32") return join(env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData", "Memento", "managed.json");
  return "/etc/memento/managed.json";
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
  return p;
}

/** Parse the file's text; anything malformed is ignored field by field (a broken file must not lock the user out). */
export function parseManagedPolicy(text: string, home: string = homedir(), source?: string): ManagedPolicy {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ...NONE, ...(source ? { source } : {}) };
  }
  const url = typeof raw.server_url === "string" ? raw.server_url.trim().replace(/\/+$/, "") : "";
  const tasks = raw.remote_tasks === "agent" || raw.remote_tasks === "none" ? raw.remote_tasks : "all";
  const roots = Array.isArray(raw.allowed_roots)
    ? raw.allowed_roots
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => resolve(expandHome(r.trim(), home)))
        .filter((r) => isAbsolute(r))
    : [];
  return {
    ...(/^https?:\/\/[^/]/.test(url) ? { serverUrl: url } : {}),
    remoteTasks: tasks,
    allowedRoots: roots,
    ...(source ? { source } : {}),
  };
}

let cached: ManagedPolicy | undefined;

/** The policy in effect (read once per process; a changed file takes effect when the app restarts). */
export function managedPolicy(env: NodeJS.ProcessEnv = process.env): ManagedPolicy {
  if (cached) return cached;
  const path = managedPolicyPath(env);
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = undefined;
  }
  cached = text === undefined ? NONE : parseManagedPolicy(text, homedir(), path);
  return cached;
}

/** For tests: forget the cached policy. */
export function resetManagedPolicy(policy?: ManagedPolicy): void {
  cached = policy;
}

/** Why the server may not start this task here, or null when it may. */
export function taskRefusal(action: string, policy: ManagedPolicy = managedPolicy()): string | null {
  if (policy.remoteTasks === "none") return "这台电脑的管理员策略不允许接收远程任务";
  if (policy.remoteTasks === "agent" && action !== "agent") return "这台电脑的管理员策略只允许运行智能体任务，不允许直接执行命令";
  return null;
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves a path to its real physical path using `realpathSync`:
 * - Follows existing symlinks via `realpathSync`.
 * - For non-existent target files/subpaths, walks up to the nearest existing ancestor
 *   (also dereferencing dangling symlinks via `lstatSync` + `readlinkSync`) and joins
 *   the remaining path segments back onto the real physical ancestor.
 * - Throws on NUL bytes or symlink loops (> MAX_SYMLINK_HOPS) so callers fail closed.
 */
export function resolveRealPath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error("无效的文件路径");
  }
  if (platform !== process.platform) {
    return platform === "win32" ? win32.resolve(targetPath) : posix.resolve(targetPath);
  }

  let current = resolve(targetPath);
  let hops = 0;
  for (;;) {
    let head = current;
    const rest: string[] = [];
    let resolvedViaLink = false;

    for (;;) {
      try {
        const real = realpathSync.native(head);
        return rest.length ? join(real, ...rest.reverse()) : real;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ELOOP") {
          throw new Error(`路径存在符号链接循环：${targetPath}`);
        }
        // Check if `head` itself is a dangling symlink pointing to a non-existent location:
        // dereference it so writes/reads through dangling symlinks cannot escape allowed roots.
        try {
          const lst = lstatSync(head);
          if (lst.isSymbolicLink()) {
            if (++hops > MAX_SYMLINK_HOPS) {
              throw new Error(`符号链接层级过深：${targetPath}`);
            }
            const linkTarget = readlinkSync(head);
            const nextHead = resolve(dirname(head), linkTarget);
            current = rest.length ? join(nextHead, ...rest.reverse()) : nextHead;
            resolvedViaLink = true;
            break;
          }
        } catch (lstatErr) {
          if (lstatErr instanceof Error && lstatErr.message.startsWith("符号链接")) {
            throw lstatErr;
          }
          // `head` genuinely does not exist yet: walk up to parent
        }
        const up = dirname(head);
        if (up === head) {
          return rest.length ? join(head, ...rest.reverse()) : head;
        }
        rest.push(basename(head));
        head = up;
      }
    }

    if (!resolvedViaLink) {
      return current;
    }
  }
}

/** Directories whose entire contents are treated as local credentials / secrets. */
const SENSITIVE_PATH_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", "keychains", ".password-store"]);

/** Standalone credential filenames blocked regardless of parent directory. */
const SENSITIVE_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pypirc",
  ".pgpass",
  "pgpass.conf",
  ".dockercfg",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

/** Sensitive credential files directly inside `~/.memento/`. */
const SENSITIVE_MEMENTO_FILES = new Set([
  "collector.json",
  "config.json",
  "config.toml",
  "daemon.json",
  "daemon.curl",
  "remote_exec_key",
  "server-profiles.json",
]);

function matchesSensitivePattern(rawPath: string, platform: NodeJS.Platform): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return true;

  const isWinStyle = platform === "win32" || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  const normalized = (isWinStyle ? win32.normalize(trimmed) : posix.normalize(trimmed.replace(/\\/g, "/"))).replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  if (segments.length === 0) return true;

  for (const seg of segments) {
    if (SENSITIVE_PATH_DIRS.has(seg)) return true;
  }

  const base = segments[segments.length - 1]!;
  if (SENSITIVE_FILENAMES.has(base)) return true;

  // Unix system shadow/password stores
  if (segments.length >= 2 && segments[0] === "etc" && (segments[1] === "shadow" || segments[1] === "gshadow" || segments[1] === "master.passwd")) {
    return true;
  }

  // ~/.docker/config.json and ~/.memento sensitive credential stores
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const next = segments[i + 1];
    if (seg === ".docker" && next === "config.json") return true;
    if (seg === ".memento" && next) {
      if (SENSITIVE_MEMENTO_FILES.has(next) || next.startsWith("remote_exec_key.")) {
        return true;
      }
      const next2 = segments[i + 2];
      if (next === "server-data" && (next2 === ".env" || next2 === ".pgpass.tmp")) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Returns true when `filePath` (or its symlink-resolved physical target) points at sensitive
 * local credentials / key material that must not be read or overwritten remotely.
 */
export function isSensitivePath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) return true;
  if (matchesSensitivePattern(filePath, platform)) return true;
  try {
    const real = resolveRealPath(filePath, platform);
    return matchesSensitivePattern(real, platform);
  } catch {
    // Fail closed on symlink loops or invalid paths
    return true;
  }
}

/** Throws when `filePath` targets a sensitive local credential/secret path (including via symlink). */
export function assertNotSensitivePath(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (isSensitivePath(filePath, platform)) {
    throw new Error(`安全策略禁止访问敏感凭据或系统密钥路径：${filePath}`);
  }
  return filePath;
}

/** Whether a path is inside one of the allowed directories (always, when none are set). */
export function pathAllowed(path: string, policy: ManagedPolicy = managedPolicy(), platform: NodeJS.Platform = process.platform): boolean {
  if (!policy.allowedRoots.length) return true;
  const pathSep = platform === "win32" ? win32.sep : platform === process.platform ? sep : posix.sep;
  const norm = (p: string) => {
    const r = resolveRealPath(p, platform);
    return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r;
  };
  let target: string;
  try {
    target = norm(path);
  } catch {
    return false;
  }
  return policy.allowedRoots.some((root) => {
    try {
      const r = norm(root);
      return target === r || target.startsWith(r.endsWith(pathSep) ? r : r + pathSep);
    } catch {
      return false;
    }
  });
}

/** Throws when the path is outside the allowed directories. */
export function assertPathAllowed(path: string, policy: ManagedPolicy = managedPolicy()): string {
  if (!pathAllowed(path, policy)) {
    throw new Error(`这台电脑的管理员策略不允许访问 ${path}（只允许 ${policy.allowedRoots.join("、")}）`);
  }
  return path;
}
