import type {
  GitDeliverResponse,
  GitDiffResponse,
  GitRestoreResponse,
  PullRequestDetail,
  PullRequestSummary,
} from "../api-types";
import { apiFetch } from "./http";

export interface PullRequestWatch {
  id: string;
  device_id: string;
  cwd: string;
  repo?: string;
  pr_number: number;
  pr_url?: string;
  pr_title?: string;
  head_sha?: string;
  conversation_id?: string | null;
  status: "watching" | "completed" | "stopped" | "expired" | string;
  last_check_state?: string;
  last_check_summary?: string;
  has_unread_attention?: boolean;
  attention_kind?: string;
  attention_summary?: string;
  last_checked_at?: string | null;
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export const gitApi = {
  getGitDiff: (body: {
    device_id: string;
    cwd: string;
    base_ref?: string;
    target_ref?: string;
    file_path?: string;
  }) =>
    apiFetch<GitDiffResponse>("/api/git/diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  restoreGitCheckpoint: (body: { device_id: string; cwd: string; target_ref: string }) =>
    apiFetch<GitRestoreResponse>("/api/git/checkpoint/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  deliverGitChanges: (body: {
    device_id: string;
    cwd: string;
    message: string;
    files?: string[];
    push?: boolean;
    create_pr?: boolean;
    pr_title?: string;
    pr_body?: string;
    pr_base?: string;
  }) =>
    apiFetch<GitDeliverResponse>("/api/git/deliver", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  /** Git repositories in a project folder on the device (itself first when it is one). */
  listGitRepos: (body: { device_id: string; cwd: string }) =>
    apiFetch<{ repos: string[] }>("/api/git/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  /** Pull requests of the repo at `cwd` on the device (through its signed-in gh). */
  listPullRequests: (body: { device_id: string; cwd: string; state?: "open" | "closed" | "merged" | "all" }) =>
    apiFetch<{ prs: PullRequestSummary[] }>("/api/git/prs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  getPullRequest: (body: { device_id: string; cwd: string; number: number }) =>
    apiFetch<PullRequestDetail>("/api/git/pr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  mergePullRequest: (body: {
    device_id: string;
    cwd: string;
    number: number;
    method?: "rebase" | "squash" | "merge";
    delete_branch?: boolean;
  }) =>
    apiFetch<{ ok: boolean; method: string; output: string }>("/api/git/pr/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  watchPullRequestChecks: (body: {
    device_id: string;
    cwd: string;
    number: number;
    conversation_id?: string | null;
  }) =>
    apiFetch<{ ok: boolean; watching?: boolean; watch_id?: string; status?: string; watch?: PullRequestWatch; id?: string }>("/api/git/pr/watch-checks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  listPullRequestWatches: () =>
    apiFetch<{ watches: PullRequestWatch[] }>("/api/git/pr/watches", {
      skipCache: true,
    }),
  stopPullRequestWatch: (id: string) =>
    apiFetch<{ ok: boolean; watch?: PullRequestWatch }>(`/api/git/pr/watches/${encodeURIComponent(id)}`, {
      method: "DELETE",
      skipCache: true,
    }),
  getPullRequestCheckLogs: (body: {
    device_id: string;
    cwd: string;
    check_url?: string;
    head_branch?: string;
    check_name?: string;
  }) =>
    apiFetch<{
      ok: boolean;
      run_id: string;
      job_id: string | null;
      check_name: string | null;
      log: string;
      truncated: boolean;
    }>("/api/git/pr/check-logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  getWorktreeStatus: (body: { device_id: string; worktree_path: string }) =>
    apiFetch<{
      ok: boolean;
      exists: boolean;
      path?: string;
      repo?: string;
      branch?: string;
      target_branch?: string;
      ahead?: number;
      dirty_count?: number;
      dirty_files?: string[];
      error?: string;
    }>("/api/git/worktree/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  mergeWorktree: (body: {
    device_id: string;
    worktree_path: string;
    repo_root?: string;
    branch?: string;
    strategy?: "merge" | "squash" | "rebase";
    target_branch?: string;
    message?: string;
    cleanup?: boolean;
    conversation_id?: string;
  }) =>
    apiFetch<{ ok: boolean; summary?: string; commit_sha?: string; cleaned?: boolean; error?: string }>(
      "/api/git/worktree/merge",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        skipCache: true,
      },
    ),
  cleanupWorktree: (body: {
    device_id: string;
    worktree_path: string;
    repo_root?: string;
    branch?: string;
    delete_branch?: boolean;
    conversation_id?: string;
  }) =>
    apiFetch<{ ok: boolean; removed?: boolean; branch_deleted?: boolean; error?: string }>(
      "/api/git/worktree/cleanup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        skipCache: true,
      },
    ),
  listWorkspaceFiles: (body: { device_id: string; cwd: string }) =>
    apiFetch<{ ok: boolean; cwd: string; files: string[]; truncated: boolean }>("/api/git/files/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  readWorkspaceFile: (body: { device_id: string; cwd: string; path: string }) =>
    apiFetch<{ ok: boolean; path: string; binary: boolean; size: number; content: string }>("/api/git/files/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  writeWorkspaceFile: (body: { device_id: string; cwd: string; path: string; content: string }) =>
    apiFetch<{ ok: boolean; path: string; size: number }>("/api/git/files/write", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  /** The user's model writes the commit message and a PR title / description for the device's changes. */
  suggestGitMessage: (body: {
    device_id: string;
    cwd: string;
    files?: string[];
    base_ref?: string;
    target_ref?: string;
  }) =>
    apiFetch<{ message: string; pr_title: string; pr_body: string; branch?: string }>("/api/git/suggest-message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
};
