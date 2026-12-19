import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolveDone) => {
    execFile("git", args, { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolveDone({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// git reports the real path (/private/var/... on macOS, long names on Windows); compare like with like.
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return normalize(path);
  }
}

export interface WorktreeRepoConfig {
  includes: string[];
  setupCommand?: string;
  setupName?: string;
}

export interface WorktreeSetupResult {
  ran: boolean;
  ok: boolean;
  exitCode: number | null;
  command?: string;
  output?: string;
}

export interface EnsureWorktreeResult {
  tree: TaskWorktree | null;
  reused?: boolean;
  copiedFiles?: string[];
  setup?: WorktreeSetupResult;
  reason?: string;
}

/**
 * Reads worktree setup & local file copy rules from repository root:
 * 1) `.worktreeinclude` (one relative file/dir/wildcard per line, `#` comments ignored)
 * 2) `.memento.json` (`worktreeInclude`, `setupScript`, or `scripts[]` with `runOnWorktreeCreate: true`)
 * 3) `t3.json` compatibility (`scripts[]` with `runOnWorktreeCreate: true`)
 * 4) `orca.sh` compatibility (executed if no explicit setup script is declared)
 */
export async function readWorktreeRepoConfig(repoRoot: string): Promise<WorktreeRepoConfig> {
  const includes: string[] = [];
  const seen = new Set<string>();
  const addInclude = (raw: string) => {
    const trimmed = raw.trim().replace(/^\/+/, "");
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) return;
    if (trimmed.includes("..") || isAbsolute(trimmed)) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      includes.push(trimmed);
    }
  };

  try {
    const incRaw = await readFile(join(repoRoot, ".worktreeinclude"), "utf8");
    for (const line of incRaw.split(/\r?\n/)) addInclude(line);
  } catch (err) {
    logDaemonDiagIfUnexpected("worktree.readIncludeFile", err, { repoRoot });
  }

  let setupCommand: string | undefined;
  let setupName: string | undefined;

  for (const cfgFile of [".memento.json", "t3.json"]) {
    try {
      const raw = await readFile(join(repoRoot, cfgFile), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (Array.isArray(parsed.worktreeInclude)) {
        for (const item of parsed.worktreeInclude) {
          if (typeof item === "string") addInclude(item);
        }
      }
      if (!setupCommand && typeof parsed.setupScript === "string" && parsed.setupScript.trim()) {
        setupCommand = parsed.setupScript.trim();
        setupName = `${cfgFile} setupScript`;
      }
      if (!setupCommand && Array.isArray(parsed.scripts)) {
        for (const s of parsed.scripts) {
          if (!s || typeof s !== "object") continue;
          const rec = s as Record<string, unknown>;
          if (rec.runOnWorktreeCreate === true && typeof rec.command === "string" && rec.command.trim()) {
            setupCommand = rec.command.trim();
            setupName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : `${cfgFile} setup`;
            break;
          }
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("worktree.readRepoConfig", err, { repoRoot });
    }
  }

  if (!setupCommand && existsSync(join(repoRoot, "orca.sh"))) {
    setupCommand = process.platform === "win32" ? "sh orca.sh" : "sh ./orca.sh";
    setupName = "orca.sh";
  }

  return { includes, setupCommand, setupName };
}

function wildcardMatches(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(name);
}

/**
 * Safely copies gitignored local files (e.g. `.env`, `.env.local`, `config/*.local.json`)
 * declared in `.worktreeinclude` / `.memento.json` from `repoRoot` into `worktreePath`.
 */
export async function copyWorktreeIncludes(
  repoRoot: string,
  worktreePath: string,
  patterns: readonly string[],
): Promise<string[]> {
  if (!patterns.length) return [];
  const rootReal = real(repoRoot);
  const copied: string[] = [];
  const seenDst = new Set<string>();
  const MAX_FILES = 50;

  const copyRel = async (relPath: string) => {
    if (copied.length >= MAX_FILES) return;
    const normRel = normalize(relPath).replace(/^([/\\])+/, "");
    if (!normRel || normRel.startsWith("..") || isAbsolute(normRel)) return;
    const segs = normRel.split(/[\\/]/);
    if (segs.includes(".git") || segs.includes("node_modules")) return;
    const src = resolve(repoRoot, normRel);
    const srcReal = real(src);
    if (srcReal !== rootReal && !srcReal.startsWith(rootReal + (process.platform === "win32" ? "\\" : "/"))) return;
    const dst = resolve(worktreePath, normRel);
    if (seenDst.has(dst) || existsSync(dst)) return;
    try {
      const st = await stat(src);
      if (st.isFile() && st.size > 20 * 1024 * 1024) return;
      await mkdir(dirname(dst), { recursive: true });
      await cp(src, dst, { recursive: st.isDirectory(), force: false, errorOnExist: false });
      seenDst.add(dst);
      copied.push(normRel.replaceAll("\\", "/"));
    } catch (err) {
      logDaemonDiagIfUnexpected("worktree.copyIncludeEntry", err, { src, dst });
    }
  };

  for (const pat of patterns) {
    if (copied.length >= MAX_FILES) break;
    if (pat.includes("*") || pat.includes("?")) {
      const parentRel = dirname(pat);
      const basePat = basename(pat);
      const parentAbs = parentRel === "." ? repoRoot : resolve(repoRoot, parentRel);
      try {
        const entries = await readdir(parentAbs);
        for (const entry of entries) {
          if (wildcardMatches(entry, basePat)) {
            await copyRel(parentRel === "." ? entry : join(parentRel, entry));
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("worktree.readdirIncludeParent", err, { parentRel });
      }
    } else {
      await copyRel(pat);
    }
  }
  return copied;
}

/** Runs a repository's worktree creation setup script inside the new worktree (bounded timeout). */
export async function runWorktreeSetupScript(
  worktreePath: string,
  command: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs = 120_000,
): Promise<WorktreeSetupResult> {
  return new Promise((resolveDone) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? "cmd.exe" : existsSync("/bin/sh") ? "/bin/sh" : "sh";
    const args = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];
    execFile(
      shell,
      args,
      { cwd: worktreePath, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        const combined = `${stdout || ""}${stderr ? `\n${stderr}` : ""}`.trim().slice(-2000);
        resolveDone({
          ran: true,
          ok: exitCode === 0,
          exitCode,
          command,
          ...(combined ? { output: combined } : {}),
        });
      },
    );
  });
}

async function isValidWorktreeForRepo(candidatePath: string, repoRoot: string, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; branch?: string; baseSha?: string }> {
  if (!candidatePath || !existsSync(candidatePath)) return { ok: false };
  const top = await git(["rev-parse", "--show-toplevel"], candidatePath, env);
  if (top.code !== 0) return { ok: false };
  const [commonA, commonB] = await Promise.all([
    git(["rev-parse", "--git-common-dir"], candidatePath, env),
    git(["rev-parse", "--git-common-dir"], repoRoot, env),
  ]);
  if (commonA.code !== 0 || commonB.code !== 0) return { ok: false };
  const resolvedA = real(resolve(candidatePath, commonA.stdout.trim()));
  const resolvedB = real(resolve(repoRoot, commonB.stdout.trim()));
  if (resolvedA !== resolvedB) return { ok: false };
  const [br, head] = await Promise.all([
    git(["symbolic-ref", "--short", "HEAD"], candidatePath, env),
    git(["rev-parse", "HEAD"], candidatePath, env),
  ]);
  return { ok: true, branch: br.stdout.trim() || "HEAD", baseSha: head.stdout.trim() };
}

/**
 * A git worktree and branch of its own for a conversation (persistent across turns) or a single task,
 * so parallel agents on the same repository never overwrite each other's changes.
 *
 * Lives outside the repository (`~/.memento/worktrees/<repo>-conv-<convId>` or `<repo>-<task>`).
 * Copies `.worktreeinclude` / `.memento.json` local files and runs worktree setup scripts on first creation.
 */
export class TaskWorktree {
  private constructor(
    readonly repoRoot: string,
    readonly path: string,
    readonly branch: string,
    readonly baseSha: string,
    /** Where the agent runs: the same subdirectory of the repository it was sent to. */
    readonly workDir: string,
    /** Conversation-scoped worktrees stay alive across turns until merged or cleaned up. */
    readonly persistent = false,
  ) {}

  /** Sets one up for a single task (legacy API, also applies `.worktreeinclude` & setup script). */
  static async create(
    dir: string,
    taskId: string,
    options: { env?: NodeJS.ProcessEnv; home?: string } = {},
  ): Promise<EnsureWorktreeResult> {
    return TaskWorktree.ensureForConversation(dir, { taskId, env: options.env, home: options.home });
  }

  /**
   * Ensures a persistent conversation worktree (when `conversationId` or `worktreePath` is given)
   * or a single-task worktree otherwise. Reuses an existing valid worktree without re-running setup.
   */
  static async ensureForConversation(
    dir: string,
    options: {
      taskId: string;
      conversationId?: string;
      worktreePath?: string;
      worktreeBranch?: string;
      env?: NodeJS.ProcessEnv;
      home?: string;
    },
  ): Promise<EnsureWorktreeResult> {
    const { env } = options;
    const top = await git(["rev-parse", "--show-toplevel"], dir, env);
    if (top.code !== 0) return { tree: null, reason: "不是 git 仓库，直接在原目录运行" };
    const root = normalize(top.stdout.trim());
    const head = await git(["rev-parse", "HEAD"], root, env);
    if (head.code !== 0) return { tree: null, reason: "仓库还没有任何提交，直接在原目录运行" };
    const base = head.stdout.trim();
    const rel = relative(real(root), real(dir));
    const subDirOf = (wtPath: string) => (rel === "" || rel.startsWith("..") ? wtPath : join(wtPath, rel));

    const convSlug = options.conversationId ? options.conversationId.replaceAll("-", "").slice(0, 8) : "";
    const persistent = Boolean(convSlug || options.worktreePath);
    const id = convSlug || options.taskId.replaceAll("-", "").slice(0, 8);
    const defaultPath = join(
      options.home ?? homeDir(),
      ".memento",
      "worktrees",
      convSlug ? `${basename(root)}-conv-${convSlug}` : `${basename(root)}-${id}`,
    );
    const targetPath = options.worktreePath && options.worktreePath.trim() ? normalize(options.worktreePath.trim()) : defaultPath;
    const targetBranch =
      options.worktreeBranch && options.worktreeBranch.trim()
        ? options.worktreeBranch.trim()
        : convSlug
          ? `memento/conv-${convSlug}`
          : `memento/${id}`;

    // 1. Reuse existing valid worktree for this conversation
    const existing = await isValidWorktreeForRepo(targetPath, root, env);
    if (existing.ok) {
      const wt = new TaskWorktree(root, targetPath, existing.branch || targetBranch, existing.baseSha || base, subDirOf(targetPath), persistent);
      return { tree: wt, reused: true, copiedFiles: [] };
    }

    // 2. Create fresh worktree (reattaching existing branch if it already exists without a directory)
    await mkdir(dirname(targetPath), { recursive: true });
    await git(["worktree", "prune"], root, env);
    const branchExists = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`], root, env)).code === 0;
    const add = branchExists
      ? await git(["worktree", "add", targetPath, targetBranch], root, env)
      : await git(["worktree", "add", "-b", targetBranch, targetPath, base], root, env);
    if (add.code !== 0) {
      return { tree: null, reason: `创建 worktree 失败，直接在原目录运行：${add.stderr.trim()}` };
    }

    // 3. Apply repo-level `.worktreeinclude` / `.memento.json` / `t3.json` / `orca.sh`
    const repoCfg = await readWorktreeRepoConfig(root);
    const copiedFiles = await copyWorktreeIncludes(root, targetPath, repoCfg.includes);
    let setup: WorktreeSetupResult | undefined;
    if (repoCfg.setupCommand) {
      setup = await runWorktreeSetupScript(targetPath, repoCfg.setupCommand, env);
    }

    const wt = new TaskWorktree(root, targetPath, targetBranch, base, subDirOf(targetPath), persistent);
    return { tree: wt, reused: false, copiedFiles, ...(setup ? { setup } : {}) };
  }

  /** What the task left behind. Persistent conversation worktrees are always kept until merged or cleaned. */
  async finish(env?: NodeJS.ProcessEnv): Promise<Record<string, unknown> & { kind: string }> {
    const status = await git(["status", "--porcelain"], this.path, env);
    const changed = new Set<string>();
    for (const line of status.stdout.split("\n")) if (line.trim().length > 3) changed.add(line.slice(3).trim());
    const diff = await git(["diff", "--name-only", this.baseSha, "HEAD"], this.path, env);
    for (const line of diff.stdout.split("\n")) if (line.trim()) changed.add(line.trim());
    const count = await git(["rev-list", "--count", `${this.baseSha}..HEAD`], this.path, env);
    const commits = Number.parseInt(count.stdout.trim(), 10) || 0;

    if (!this.persistent && !changed.size && !commits) {
      await git(["worktree", "remove", "--force", this.path], this.repoRoot, env);
      await git(["branch", "-D", this.branch], this.repoRoot, env);
      return { kind: "worktree", status: "removed", branch: this.branch, persistent: false };
    }
    const files = [...changed].sort();
    return {
      kind: "worktree",
      status: "kept",
      persistent: this.persistent,
      branch: this.branch,
      path: this.path,
      repo: this.repoRoot,
      commits,
      files: files.slice(0, 30),
      file_count: files.length,
    };
  }

  /** Inspects an existing worktree's branch, dirty count, ahead count, and parent repository root. */
  static async status(worktreePath: string, env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    if (!worktreePath || !existsSync(worktreePath)) {
      return { ok: true, exists: false, path: worktreePath };
    }
    const [top, common, br, porcelain] = await Promise.all([
      git(["rev-parse", "--show-toplevel"], worktreePath, env),
      git(["rev-parse", "--git-common-dir"], worktreePath, env),
      git(["symbolic-ref", "--short", "HEAD"], worktreePath, env),
      git(["status", "--porcelain"], worktreePath, env),
    ]);
    if (top.code !== 0) return { ok: false, exists: false, error: "指定路径不是有效的 Git Worktree" };
    const commonAbs = resolve(worktreePath, common.stdout.trim());
    const repoRoot = basename(commonAbs) === ".git" ? dirname(commonAbs) : normalize(top.stdout.trim());
    const branch = br.stdout.trim() || "HEAD";
    const mainBr = (await git(["symbolic-ref", "--short", "HEAD"], repoRoot, env)).stdout.trim() || "main";
    const aheadRaw = mainBr && branch !== "HEAD" ? (await git(["rev-list", "--count", `${mainBr}..${branch}`], repoRoot, env)).stdout.trim() : "0";
    const dirtyFiles = porcelain.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      ok: true,
      exists: true,
      path: normalize(top.stdout.trim()),
      repo: repoRoot,
      branch,
      target_branch: mainBr,
      ahead: Number.parseInt(aheadRaw, 10) || 0,
      dirty_count: dirtyFiles.length,
      dirty_files: dirtyFiles.slice(0, 30),
    };
  }

  /** Merges a worktree branch back into the main checkout (`merge` / `squash` / `rebase`) with optional cleanup. */
  static async mergeBack(
    opts: {
      repoRoot?: string;
      worktreePath: string;
      branch?: string;
      strategy?: "merge" | "squash" | "rebase";
      targetBranch?: string;
      message?: string;
      cleanup?: boolean;
    },
    env?: NodeJS.ProcessEnv,
  ): Promise<Record<string, unknown>> {
    const st = await TaskWorktree.status(opts.worktreePath, env);
    if (!st.ok || !st.exists) return { ok: false, error: "Worktree 不存在或已清理" };
    const repoRoot = opts.repoRoot?.trim() || String(st.repo || "");
    const branch = opts.branch?.trim() || String(st.branch || "");
    if (!repoRoot || !branch || branch === "HEAD") return { ok: false, error: "无法确定 Worktree 分支或主仓库路径" };
    if (Number(st.dirty_count || 0) > 0) {
      return { ok: false, error: `Worktree 内还有 ${st.dirty_count} 个未提交改动，请先提交后再合并回主分支` };
    }
    const mainDirty = (await git(["status", "--porcelain"], repoRoot, env)).stdout.trim();
    if (mainDirty) {
      return { ok: false, error: "主工作区存在未提交改动，为避免覆盖请先提交或暂存主目录改动后再合并" };
    }

    const currentMainBranch = (await git(["symbolic-ref", "--short", "HEAD"], repoRoot, env)).stdout.trim();
    const targetBranch = opts.targetBranch?.trim() || currentMainBranch;
    if (targetBranch && targetBranch !== currentMainBranch) {
      const sw = await git(["checkout", targetBranch], repoRoot, env);
      if (sw.code !== 0) return { ok: false, error: `切换到目标分支 ${targetBranch} 失败：${sw.stderr.trim()}` };
    }

    const strategy = opts.strategy ?? "merge";
    let res: GitResult;
    if (strategy === "rebase") {
      // Rebase worktree branch onto targetBranch first, then fast-forward targetBranch
      const rb = await git(["rebase", targetBranch], opts.worktreePath, env);
      if (rb.code !== 0) {
        await git(["rebase", "--abort"], opts.worktreePath, env);
        return { ok: false, error: `变基合并冲突（已自动中止保持安全）：${(rb.stderr || rb.stdout).trim().slice(0, 300)}` };
      }
      res = await git(["merge", "--ff-only", branch], repoRoot, env);
    } else if (strategy === "squash") {
      res = await git(["merge", "--squash", branch], repoRoot, env);
      if (res.code === 0) {
        const msg = opts.message?.trim() || `chore(worktree): 合并分支 ${branch}`;
        res = await git(["commit", "-m", msg], repoRoot, env);
      }
    } else {
      const msg = opts.message?.trim();
      res = await git(msg ? ["merge", "--no-ff", "-m", msg, branch] : ["merge", branch], repoRoot, env);
    }

    if (res.code !== 0) {
      if (strategy === "merge") await git(["merge", "--abort"], repoRoot, env);
      return { ok: false, error: `合并分支 ${branch} 失败：${(res.stderr || res.stdout).trim().slice(0, 300)}` };
    }

    const headSha = (await git(["rev-parse", "HEAD"], repoRoot, env)).stdout.trim();
    let cleaned = false;
    if (opts.cleanup !== false) {
      const rmRes = await TaskWorktree.cleanup({ repoRoot, worktreePath: opts.worktreePath, branch, deleteBranch: true }, env);
      cleaned = Boolean(rmRes.ok);
    }
    return {
      ok: true,
      repo: repoRoot,
      branch,
      target_branch: targetBranch,
      strategy,
      commit_sha: headSha,
      cleaned,
      summary: `已通过 ${strategy} 将 ${branch} 合并到 ${targetBranch}（${headSha.slice(0, 8)}）${cleaned ? "并清理 Worktree" : ""}`,
    };
  }

  /** Safely removes a worktree directory and optionally deletes its branch. */
  static async cleanup(
    opts: { repoRoot?: string; worktreePath: string; branch?: string; deleteBranch?: boolean },
    env?: NodeJS.ProcessEnv,
  ): Promise<Record<string, unknown>> {
    const st = await TaskWorktree.status(opts.worktreePath, env);
    const repoRoot = opts.repoRoot?.trim() || String(st.repo || "");
    const branch = opts.branch?.trim() || String(st.branch || "");
    if (repoRoot && opts.worktreePath) {
      await git(["worktree", "remove", "--force", opts.worktreePath], repoRoot, env);
      await git(["worktree", "prune"], repoRoot, env);
    }
    if (existsSync(opts.worktreePath)) {
      await rm(opts.worktreePath, { recursive: true, force: true }).catch(() => {});
    }
    let branchDeleted = false;
    if (opts.deleteBranch && repoRoot && branch && branch.startsWith("memento/")) {
      const del = await git(["branch", "-D", branch], repoRoot, env);
      branchDeleted = del.code === 0;
    }
    return { ok: true, removed: true, path: opts.worktreePath, branch, branch_deleted: branchDeleted };
  }

  /**
   * Scans ~/.memento/worktrees and ~/.memento/cache for orphaned worktrees and stale temporary files
   * older than maxAgeMs (default 24h), safely reclaiming disk space.
   */
  static async cleanupStale(options: { home?: string; maxAgeMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
    const baseDir = options.home ?? homeDir();
    const worktreeDir = join(baseDir, ".memento", "worktrees");
    const cacheDir = join(baseDir, ".memento", "cache");
    const maxAge = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
    let cleaned = 0;

    // 1. Clean stale worktrees (conversation-scoped worktrees get a 7-day retention window)
    try {
      const entries = await readdir(worktreeDir, { withFileTypes: true });
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const targetDir = join(worktreeDir, entry.name);
        const ageLimit = entry.name.includes("-conv-") ? Math.max(maxAge, 7 * 24 * 60 * 60 * 1000) : maxAge;
        try {
          const stats = await stat(targetDir);
          if (now - stats.mtimeMs > ageLimit) {
            const status = await git(["status", "--porcelain"], targetDir, options.env);
            if (status.code === 0 && !status.stdout.trim()) {
              await rm(targetDir, { recursive: true, force: true });
              cleaned++;
            }
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("worktree.cleanupStale.worktreeEntry", err, { targetDir }, { extraExpectedCodes: ["EBUSY"] });
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("worktree.cleanupStale.worktreeDir", err, { worktreeDir });
    }

    // 2. Clean stale temporary cache/media artifacts
    try {
      const cacheEntries = await readdir(cacheDir, { withFileTypes: true });
      const now = Date.now();
      for (const entry of cacheEntries) {
        const targetPath = join(cacheDir, entry.name);
        try {
          const stats = await stat(targetPath);
          if (now - stats.mtimeMs > maxAge) {
            await rm(targetPath, { recursive: true, force: true });
            cleaned++;
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("worktree.cleanupStale.cacheEntry", err, { targetPath }, { extraExpectedCodes: ["EBUSY"] });
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("worktree.cleanupStale.cacheDir", err, { cacheDir });
    }

    // 3. Clean stale temporary agent image & attachment folders (/data2/memento/{images,attachments} & /tmp/memento_{images,attachments})
    const imgDirs = [
      "/data2/memento/images",
      "/tmp/memento_images",
      "/data2/memento/attachments",
      "/tmp/memento_attachments",
    ];
    for (const idir of imgDirs) {
      try {
        const entries = await readdir(idir, { withFileTypes: true });
        const now = Date.now();
        for (const entry of entries) {
          const targetPath = join(idir, entry.name);
          try {
            const stats = await stat(targetPath);
            if (now - stats.mtimeMs > maxAge) {
              await rm(targetPath, { recursive: true, force: true });
              cleaned++;
            }
          } catch (err) {
            logDaemonDiagIfUnexpected("worktree.cleanupStale.mediaEntry", err, { targetPath }, { extraExpectedCodes: ["EBUSY"] });
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("worktree.cleanupStale.mediaDir", err, { idir });
      }
    }

    return cleaned;
  }
}
