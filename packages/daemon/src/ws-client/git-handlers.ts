import { isAbsolute, resolve } from "node:path";

import { executionEnvironment } from "../exec-env.js";
import { deviceFilePath } from "../file-path.js";
import { deliverGitChanges, getGitDiff, restoreGitCheckpoint } from "../git-checkpoint.js";
import { assertNotSensitivePath, assertPathAllowed, taskRefusal } from "../managed-policy.js";
import { TaskWorktree } from "../worktree.js";
import type { WsHandlerContext } from "./protocol.js";

/** Returns structured per-file diffs (working tree or turn checkpoint) for the web Diff Reviewer. */
export async function handleGitDiff(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const cwd = ctx.resolveAllowedPath(String(data.cwd ?? ""));
    let filePath: string | undefined;
    if (typeof data.file_path === "string" && data.file_path.trim()) {
      const rawFp = data.file_path.trim();
      const candidate = isAbsolute(rawFp) ? deviceFilePath(rawFp) : resolve(cwd, rawFp);
      assertPathAllowed(candidate);
      assertNotSensitivePath(candidate);
      filePath = rawFp;
    }
    const res = await getGitDiff({
      cwd,
      baseRef: typeof data.base_ref === "string" ? data.base_ref : undefined,
      targetRef: typeof data.target_ref === "string" ? data.target_ref : undefined,
      filePath,
      env: await executionEnvironment(),
    });
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Safely restores the working tree to a hidden Memento turn checkpoint ref. */
export async function handleGitCheckpointRestore(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
      return;
    }
    const cwd = ctx.resolveAllowedPath(String(data.cwd ?? ""));
    const targetRef = String(data.target_ref ?? "");
    const res = await restoreGitCheckpoint({
      cwd,
      targetRef,
      env: await executionEnvironment(),
    });
    ctx.log(`Git checkpoint restore in ${cwd} -> ${targetRef}: ${res.ok ? "ok" : res.error}`);
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** One-click stage, commit, optional push, and optional GitHub PR creation on this device. */
export async function handleGitCommitPushPr(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
      return;
    }
    const cwd = ctx.resolveAllowedPath(String(data.cwd ?? ""));
    const files = Array.isArray(data.files) ? data.files.map(String) : undefined;
    if (files) {
      for (const f of files) {
        const candidate = isAbsolute(f) ? deviceFilePath(f) : resolve(cwd, f);
        assertPathAllowed(candidate);
        assertNotSensitivePath(candidate);
      }
    }
    const res = await deliverGitChanges({
      cwd,
      message: String(data.message ?? ""),
      files,
      push: Boolean(data.push),
      createPr: Boolean(data.create_pr),
      prTitle: typeof data.pr_title === "string" ? data.pr_title : undefined,
      prBody: typeof data.pr_body === "string" ? data.pr_body : undefined,
      prBase: typeof data.pr_base === "string" ? data.pr_base : undefined,
      env: await executionEnvironment(),
    });
    ctx.log(`Git deliver in ${cwd}: ${res.ok ? res.summary ?? "ok" : res.error}`);
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Inspects a persistent conversation worktree's branch, ahead commits, and dirty files. */
export async function handleGitWorktreeStatus(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const worktreePath = ctx.resolveAllowedPath(String(data.worktree_path ?? data.cwd ?? ""));
    const res = await TaskWorktree.status(worktreePath, await executionEnvironment());
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Merges a conversation worktree branch back into its parent repo branch (`merge` / `squash` / `rebase`). */
export async function handleGitWorktreeMerge(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
      return;
    }
    const worktreePath = ctx.resolveAllowedPath(String(data.worktree_path ?? ""));
    const repoRoot = data.repo_root ? ctx.resolveAllowedPath(String(data.repo_root)) : undefined;
    const strategyRaw = String(data.strategy ?? "merge");
    const strategy = strategyRaw === "squash" || strategyRaw === "rebase" ? strategyRaw : "merge";
    const res = await TaskWorktree.mergeBack(
      {
        repoRoot,
        worktreePath,
        branch: typeof data.branch === "string" ? data.branch : undefined,
        strategy,
        targetBranch: typeof data.target_branch === "string" ? data.target_branch : undefined,
        message: typeof data.message === "string" ? data.message : undefined,
        cleanup: data.cleanup !== false,
      },
      await executionEnvironment(),
    );
    ctx.log(`Git worktree merge ${worktreePath} (${strategy}): ${res.ok ? res.summary ?? "ok" : res.error}`);
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Removes a conversation worktree directory and optionally deletes its memento/* branch. */
export async function handleGitWorktreeCleanup(ctx: WsHandlerContext, data: Record<string, unknown>): Promise<void> {
  const reqId = String(data.req_id ?? "");
  try {
    const refusal = taskRefusal("agent");
    if (refusal) {
      ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
      return;
    }
    const worktreePath = ctx.resolveAllowedPath(String(data.worktree_path ?? ""));
    const repoRoot = data.repo_root ? ctx.resolveAllowedPath(String(data.repo_root)) : undefined;
    const res = await TaskWorktree.cleanup(
      {
        repoRoot,
        worktreePath,
        branch: typeof data.branch === "string" ? data.branch : undefined,
        deleteBranch: data.delete_branch !== false,
      },
      await executionEnvironment(),
    );
    ctx.log(`Git worktree cleanup ${worktreePath}: ${res.ok ? "ok" : res.error}`);
    ctx.sendJson({ type: "git_resp", req_id: reqId, ...res });
  } catch (e) {
    ctx.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}
