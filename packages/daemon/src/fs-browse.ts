import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { deviceFilePath } from "./file-path.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { assertPathAllowed, managedPolicy, pathAllowed, type ManagedPolicy } from "./managed-policy.js";
import { homeDir } from "./config.js";

export interface DirectoryEntry {
  name: string;
  path: string;
  has_git?: boolean;
}

export interface DirectoryRoot {
  label: string;
  path: string;
}

export interface ListDirectoriesResult {
  ok: boolean;
  path?: string;
  parent?: string | null;
  platform?: NodeJS.Platform;
  sep?: string;
  home?: string;
  roots?: DirectoryRoot[];
  entries?: DirectoryEntry[];
  truncated?: boolean;
  error?: string;
}

export interface CreateDirectoryResult {
  ok: boolean;
  path?: string;
  name?: string;
  parent?: string;
  created?: boolean;
  error?: string;
}

const MAX_DIR_ENTRIES = 400;
const INVALID_NAME_RE = /[<>:"/\\|?*\u0000-\u001f]/;

/** Validate a single directory name (no path traversal, separators, control chars, or Windows-illegal chars). */
export function validateDirectoryName(rawName: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = rawName.trim();
  if (!name) return { ok: false, error: "目录名不能为空" };
  if (name === "." || name === "..") return { ok: false, error: "目录名不能为 . 或 .." };
  if (name.length > 180) return { ok: false, error: "目录名过长（最多 180 个字符）" };
  if (INVALID_NAME_RE.test(name)) return { ok: false, error: "目录名包含非法字符（不能包含 / \\ : * ? \" < > |）" };
  if (/[.\s]$/.test(name)) return { ok: false, error: "目录名不能以空格或句点结尾" };
  return { ok: true, name };
}

function expandTargetPath(rawPath: string | undefined, home: string, policy: ManagedPolicy): string {
  const cleaned = deviceFilePath(String(rawPath ?? "")).trim();
  if (!cleaned || cleaned === "~") {
    if (policy.allowedRoots.length > 0) {
      const firstExisting = policy.allowedRoots.find((r) => existsSync(r));
      return resolve(firstExisting ?? policy.allowedRoots[0]!);
    }
    return resolve(home);
  }
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return resolve(join(home, cleaned.slice(2)));
  }
  return resolve(cleaned);
}

function listQuickRoots(home: string, platform: NodeJS.Platform, policy: ManagedPolicy): DirectoryRoot[] {
  const seen = new Set<string>();
  const roots: DirectoryRoot[] = [];
  const pushRoot = (label: string, raw: string) => {
    const p = resolve(raw);
    const key = platform === "win32" || platform === "darwin" ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    if (!pathAllowed(p, policy, platform)) return;
    try {
      if (!statSync(p).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(key);
    roots.push({ label, path: p });
  };

  if (policy.allowedRoots.length > 0) {
    for (const r of policy.allowedRoots) {
      pushRoot(r, r);
    }
    return roots;
  }

  pushRoot("主目录", home);
  const commonSubs: Array<[string, string]> = [
    ["dev", "dev"],
    ["Desktop/dev", "Desktop/dev"],
    ["Projects", "Projects"],
    ["Workspace", "Workspace"],
    ["Desktop", "桌面"],
    ["Documents", "文档"],
    ["Downloads", "下载"],
  ];
  for (const [sub, label] of commonSubs) {
    pushRoot(label, join(home, sub));
  }

  if (platform === "win32") {
    for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
      const drive = `${letter}:\\`;
      if (existsSync(drive)) pushRoot(`${letter}:`, drive);
    }
  } else {
    pushRoot("根目录 (/)", "/");
  }
  return roots;
}

export async function listDirectories(
  rawPath?: string,
  opts?: { showHidden?: boolean; home?: string; platform?: NodeJS.Platform; policy?: ManagedPolicy },
): Promise<ListDirectoriesResult> {
  const home = opts?.home ?? homeDir();
  const platform = opts?.platform ?? process.platform;
  const policy = opts?.policy ?? managedPolicy();
  const showHidden = Boolean(opts?.showHidden);

  try {
    const target = expandTargetPath(rawPath, home, policy);
    if (!isAbsolute(target)) {
      return { ok: false, error: `路径必须是绝对路径：${target}` };
    }
    assertPathAllowed(target, policy);

    let st;
    try {
      st = await stat(target);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return {
        ok: false,
        error: code === "ENOENT" ? `目录不存在：${target}` : `无法访问目录：${e instanceof Error ? e.message : String(e)}`,
        home,
        platform,
        sep,
        roots: listQuickRoots(home, platform, policy),
      };
    }
    if (!st.isDirectory()) {
      return {
        ok: false,
        error: `不是目录：${target}`,
        home,
        platform,
        sep,
        roots: listQuickRoots(home, platform, policy),
      };
    }

    const dirents = await readdir(target, { withFileTypes: true });
    const entries: DirectoryEntry[] = [];
    for (const d of dirents) {
      if (!showHidden && d.name.startsWith(".")) continue;
      let isDirectory = d.isDirectory();
      const childPath = join(target, d.name);
      if (!isDirectory && d.isSymbolicLink()) {
        try {
          isDirectory = (await stat(childPath)).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      if (!isDirectory) continue;
      if (!pathAllowed(childPath, policy, platform)) continue;
      const hasGit = existsSync(join(childPath, ".git"));
      entries.push({ name: d.name, path: childPath, ...(hasGit ? { has_git: true } : {}) });
    }

    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const truncated = entries.length > MAX_DIR_ENTRIES;
    const limited = truncated ? entries.slice(0, MAX_DIR_ENTRIES) : entries;

    const rawParent = dirname(target);
    const parent = rawParent !== target && pathAllowed(rawParent, policy, platform) ? rawParent : null;

    return {
      ok: true,
      path: target,
      parent,
      platform,
      sep,
      home,
      roots: listQuickRoots(home, platform, policy),
      entries: limited,
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      home,
      platform,
      sep,
      roots: listQuickRoots(home, platform, policy),
    };
  }
}

export async function createDirectory(
  rawParent: string,
  rawName: string,
  opts?: { home?: string; platform?: NodeJS.Platform; policy?: ManagedPolicy },
): Promise<CreateDirectoryResult> {
  const home = opts?.home ?? homeDir();
  const policy = opts?.policy ?? managedPolicy();

  const check = validateDirectoryName(rawName);
  if (!check.ok) return { ok: false, error: check.error };

  try {
    const parent = expandTargetPath(rawParent, home, policy);
    assertPathAllowed(parent, policy);

    let pst;
    try {
      pst = await stat(parent);
    } catch {
      return { ok: false, error: `父目录不存在：${parent}` };
    }
    if (!pst.isDirectory()) return { ok: false, error: `父路径不是目录：${parent}` };

    const target = resolve(join(parent, check.name));
    assertPathAllowed(target, policy);

    try {
      const existing = await stat(target);
      if (existing.isDirectory()) {
        return { ok: true, path: target, name: check.name, parent, created: false };
      }
      return { ok: false, error: `已存在同名文件：${check.name}` };
    } catch (err) {
      logDaemonDiagIfUnexpected("fs-browse.statTargetBeforeMkdir", err, { target });
    }

    await mkdir(target, { recursive: false });
    return { ok: true, path: target, name: check.name, parent, created: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
