export { resolveCoreLocale, type CoreLocale } from "./locale.js";

/** One step of a structured agent run, as reported by the device (see the daemon's agent stream). */
export type TaskToolStatus = "running" | "background" | "done" | "failed";

export type TaskEvent = { at?: string } & (
  | {
      kind: "tool";
      id?: string;
      name?: string;
      detail?: string;
      status?: TaskToolStatus;
      output?: string;
      /** Subagent / child-thread / swarm worker that executed this tool call, when nested. */
      subagent_id?: string;
      subagent_name?: string;
    }
  | {
      /** A subagent, swarm worker, workflow node, or Codex child thread spawned by the main agent. */
      kind: "subagent";
      id: string;
      name?: string;
      role?: string;
      agent_type?: "subagent" | "swarm" | "workflow" | "team" | string;
      detail?: string;
      status?: TaskToolStatus;
      output?: string;
      parent_id?: string;
    }
  | { kind: "text"; text: string }
  | { kind: "text_delta"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "session"; session_id: string; model?: string }
  | {
      kind: "usage";
      cost_usd?: number;
      /** Everything the run's requests read, the prompt cache included */
      input_tokens?: number;
      cache_read_tokens?: number;
      cache_write_tokens?: number;
      output_tokens?: number;
      duration_ms?: number;
      turns?: number;
    }
  | { kind: "error"; message: string }
  /** Claude Code summarized the context so far: auto at the compact window, or a /compact */
  | { kind: "compact"; trigger?: string; pre_tokens?: number }
  /** A follow-up the user sent to a running task: sent/delivered, queued for next turn, too late, or not supported by that agent. */
  | {
      kind: "steer";
      text: string;
      status: "sent" | "queued" | "delivered" | "late" | "unsupported";
      images?: string[];
      attachments?: Array<{
        id?: string;
        name?: string;
        mime?: string | null;
        size?: number;
        kind?: string;
        url: string;
        local_path?: string | null;
      }>;
    }
  /** The background tasks (shells, subagents) still running, the whole list each time it changes; the run lasts until they end */
  | { kind: "background"; tasks: Array<{ id: string; description?: string }> }
  | {
      kind: "worktree";
      status: "created" | "kept" | "removed" | "skipped";
      branch?: string;
      path?: string;
      repo?: string;
      commits?: number;
      files?: string[];
      file_count?: number;
      reason?: string;
    }
  /** Hidden Git ref snapshot (`refs/memento/checkpoints/<id>/...`) captured around a turn for diff & revert. */
  | {
      kind: "checkpoint";
      id: string;
      status: "created" | "unchanged";
      repo_root?: string;
      branch?: string;
      before_ref?: string;
      after_ref?: string;
      files_changed?: number;
      insertions?: number;
      deletions?: number;
      files?: Array<{ path: string; status?: string; additions?: number; deletions?: number }>;
    }
  /**
   * The code is on another device: synced from it before the run (`syncing` → `synced`), what the
   * agent changed sent back after it (`applied` into its working tree, `conflict` → kept on `branch`,
   * `saved` as a patch only, `pending` until that device is online again, `unchanged`, `failed`).
   * The commits the agent made go back as commits: onto that device's branch (`committed: "branch"`)
   * or kept on `commit_branch`; when the agent pushed, that device pushes them (`push`).
   */
  | {
      kind: "workspace";
      status: "syncing" | "synced" | "applied" | "conflict" | "saved" | "pending" | "unchanged" | "failed";
      source?: string;
      path?: string;
      branch?: string;
      bytes?: number;
      /** Of those, what came straight from the source over a direct (WebRTC) channel */
      direct_bytes?: number;
      seconds?: number;
      files?: Array<{ path: string; status?: string }>;
      left_behind?: Array<{ path: string; size: number }>;
      patch_path?: string;
      error?: string;
      commits?: Array<{ sha: string; subject: string }>;
      committed?: "branch" | "kept";
      commit_branch?: string;
      commits_error?: string;
      push?: { status: "pushed" | "rejected" | "failed" | "skipped"; remote?: string; branch?: string; detail?: string; rebased?: number };
    }
  /** The agent ran a command on the device the code is on (memento-source): sent (`running`), then its exit code or why it couldn't run. */
  | { kind: "source_exec"; status: "running" | "done" | "failed"; command: string; source?: string; exit_code?: number; error?: string; seconds?: number }
  /** The session's latest copy was on another device: fetched before resuming (`fetched`), or the one here was up to date (`current`). */
  | { kind: "session_sync"; status: "fetched" | "current"; bytes?: number; direct_bytes?: number }
  | {
      kind: "question";
      id?: string;
      tool?: string;
      /** Short label for the question (Claude Code's AskUserQuestion, Codex's request_user_input) */
      header?: string;
      question: string;
      options?: Array<TaskQuestionOption | string>;
      is_multi_select?: boolean;
      approval?: boolean;
      status?: "waiting" | "answered";
      answer?: string;
    }
);

export interface TaskQuestionOption {
  label: string;
  description?: string;
  value?: string;
}

/** A risky operation the agent performed during a task. */
export interface TaskAlert {
  label?: string;
  detail?: string;
  tool?: string;
}

/** The outcome of a device task (run_on_device). */
export interface TaskResult {
  task_id?: string;
  device_id?: string;
  device_name?: string;
  action?: string;
  binary?: string;
  status?: string;
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  error?: string | null;
  error_type?: string | null;
  note?: string;
  session_id?: string | null;
  session_reset?: boolean;
  devices?: unknown[];
  alerts?: TaskAlert[];
  events?: TaskEvent[];
}

export interface AskSource {
  document_id?: string;
  title?: string;
  relative_path?: string;
  tool_id?: string;
  score?: number;
  [key: string]: unknown;
}

/** Events of one ask run, in the order the server streams them. */
export type AskStreamEvent =
  | { type: "run_started"; conversation_id?: string; run_id?: string; execution_mode?: string }
  | { type: "conversation_id"; id: string; title?: string; execution_mode?: string; user_created_at?: string }
  | { type: "sources"; sources: AskSource[] }
  | {
      type: "context_stats";
      estimated_tokens?: number;
      raw_tokens?: number;
      budget_tokens?: number;
      total_turns?: number;
      active_turns?: number;
      compacted_turns?: number;
      has_checkpoint?: boolean;
      checkpoint_summary?: string;
      compact_recommended?: boolean;
      in_loop?: boolean;
    }
  | {
      type: "context_compacted";
      scope?: "history" | "tool_output" | string;
      mode?: "auto" | "manual" | string;
      before_tokens?: number;
      after_tokens?: number;
      saved_tokens?: number;
      compacted_turns?: number;
      summary?: string;
    }
  | {
      type: "tool_call";
      id?: string;
      tool_call_id?: string;
      name: string;
      args?: Record<string, unknown>;
      device_name?: string;
      binary?: string;
      call?: Record<string, unknown>;
    }
  | { type: "task_progress"; task_id?: string; tool_call_id?: string; device_id?: string; device_name?: string; action?: string; binary?: string; status?: string }
  | { type: "task_chunk"; task_id?: string | null; tool_call_id?: string; device_name?: string; action?: string; binary?: string; stream: "stdout" | "stderr"; text: string }
  | { type: "tool_stream"; task_id?: string | null; tool_call_id?: string; device_name?: string; action?: string; binary?: string; stream?: "stdout" | "stderr"; text: string }
  | { type: "task_alert"; task_id?: string; tool_call_id?: string; device_name?: string; alert: TaskAlert }
  | {
      type: "alert";
      level?: "info" | "warn" | "error" | string;
      code?: string;
      tool?: string;
      outcome?: string;
      message: string;
    }
  | { type: "task_event"; task_id?: string; tool_call_id?: string; device_name?: string; action?: string; binary?: string; event: TaskEvent }
  | { type: "checkpoint"; data?: { task_id?: string; session_id?: string; [key: string]: unknown } }
  | { type: "tool_result"; task_id?: string; tool_call_id?: string; result: TaskResult }
  | { type: "thinking"; text: string }
  | { type: "delta"; text: string }
  | { type: "done"; assistant_created_at?: string; duration_ms?: number; cached?: boolean }
  | { type: "cancelled"; message?: string }
  | { type: "error"; message: string }
  | { type: "ping" };

export type ChatAttachmentKind = "image" | "audio" | "video" | "document" | "text" | "archive" | "file";

/** A non-image (or general) file attached to an Ask turn and stored in server object storage. */
export interface ChatAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: ChatAttachmentKind;
  url: string;
  /** Optional local path on the executing device once materialized (e.g. /tmp/memento_attachments/<conv>/<name>). */
  local_path?: string;
}

/** What POST /api/ask takes. */
export interface AskRequest {
  question: string;
  conversation_id?: string;
  /** Client-generated per send; a retry with the same id attaches to the first attempt's run. */
  request_id?: string;
  history?: Array<{ role: "user" | "assistant"; content: string; [key: string]: unknown }>;
  device_id?: string;
  cwd?: string;
  agent_mode?: boolean;
  execution_mode?: "ai" | "claude" | "codex" | "antigravity" | "workbuddy" | "shell" | (string & {});
  model?: string;
  effort?: string;
  permission_mode?: string;
  project_id?: string;
  session_id?: string;
  fork?: boolean;
  compact_mode?: boolean;
  timeout_seconds?: number;
  images?: string[];
  attachments?: ChatAttachment[];
  /** Run the agent in its own git worktree and branch. */
  worktree?: boolean;
  /** The device the code is on, when it isn't the one running the agent ("" clears it). */
  source_device_id?: string;
}
