import { authFetch, getApiBase } from "../server-endpoint";
import type {
  AskConversationDetail,
  AskConversationSummary,
  AskRunStatus,
  AskRunSummary,
  ConversationConfig,
  ConversationHandoffResponse,
} from "../api-types";
import { apiFetch, fresh, invalidateApiCache, post, type FetchOptions } from "./http";

// Coming back to the page asks for the same run status from several places at once (the open
// conversation's watchdog and loader, the runs monitor, the history drawer, the push connection coming
// back up), spread over a second or more on a phone: within this long they share one request. What
// changes a run (a pushed ask_run, one started or stopped here) forgets it first.
const RUN_STATUS_SHARE_MS = 2_000;
interface SharedRunsEntry {
  startedAt: number;
  resolvedAt: number | null;
  recent: number;
  promise: Promise<AskRunSummary[]>;
  data?: AskRunSummary[];
}
let _runsShared: SharedRunsEntry | null = null;
const _runShared = new Map<string, { at: number; promise: Promise<AskRunStatus> }>();

/** The next ask for the run list and this conversation's run (every one's, without an id) goes to the server. */
export function forgetRunStatus(conversationId?: string): void {
  _runsShared = null;
  if (conversationId) _runShared.delete(conversationId);
  else _runShared.clear();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", () => {
    forgetRunStatus();
  });
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const aborted = () => new DOMException("Aborted", "AbortError");
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const RESUME_FETCH_TIMEOUT_MS = 8_000;

function projectRunsForRecent(
  runs: AskRunSummary[],
  requestedRecent: number,
  sourceRecent: number,
): AskRunSummary[] {
  if (requestedRecent === 0 && sourceRecent > 0 && Array.isArray(runs)) {
    return runs.filter((r) => !r.done);
  }
  return runs;
}

/** Runs going, and those finished in the last `recentSeconds`. A shared answer may reach further back. */
function listAskRunsShared(recentSeconds: number, opts?: { force?: boolean; timeoutMs?: number }): Promise<AskRunSummary[]> {
  const now = Date.now();
  const shared = _runsShared;
  if (!opts?.force && shared && shared.recent >= recentSeconds) {
    if (shared.resolvedAt !== null) {
      if (now - shared.resolvedAt < RUN_STATUS_SHARE_MS) {
        return Promise.resolve(projectRunsForRecent(shared.data ?? [], recentSeconds, shared.recent));
      }
    } else if (now - shared.startedAt < RUN_STATUS_SHARE_MS) {
      return shared.promise.then((runs) => projectRunsForRecent(runs, recentSeconds, shared.recent));
    }
  }
  const promise = fresh<AskRunSummary[]>(`/api/ask/runs${recentSeconds > 0 ? `?recent=${recentSeconds}` : ""}`, {
    timeoutMs: opts?.timeoutMs ?? RESUME_FETCH_TIMEOUT_MS,
    dedupInflight: !opts?.force,
  });
  const entry: SharedRunsEntry = { startedAt: now, resolvedAt: null, recent: recentSeconds, promise };
  _runsShared = entry;
  promise.then(
    (runs) => {
      if (_runsShared === entry) {
        entry.resolvedAt = Date.now();
        entry.data = runs;
      }
    },
    () => {
      // A failure isn't shared: the next ask tries again
      if (_runsShared === entry) _runsShared = null;
    },
  );
  return promise;
}

function getAskRunStatusShared(
  conversationId: string,
  signal?: AbortSignal,
  opts?: { force?: boolean; timeoutMs?: number },
): Promise<AskRunStatus> {
  const now = Date.now();
  const shared = _runShared.get(conversationId);
  if (!opts?.force && shared && now - shared.at < RUN_STATUS_SHARE_MS) return abortable(shared.promise, signal);
  for (const [id, e] of _runShared) if (now - e.at >= RUN_STATUS_SHARE_MS) _runShared.delete(id);
  const timeoutMs = opts?.timeoutMs ?? RESUME_FETCH_TIMEOUT_MS;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new DOMException("Run status timed out", "AbortError")), timeoutMs);
  const promise = authFetch(`${getApiBase()}/api/ask/conversations/${conversationId}/run`, {
    signal: timeoutCtrl.signal,
    cache: "no-store",
  })
    .then(async (res): Promise<AskRunStatus> => {
      if (res.status === 404) return { ok: true, run: null };
      if (!res.ok) return { ok: false, run: null };
      return { ok: true, run: await res.json() };
    })
    .finally(() => clearTimeout(timer));
  const entry = { at: now, promise };
  _runShared.set(conversationId, entry);
  const drop = () => {
    if (_runShared.get(conversationId) === entry) _runShared.delete(conversationId);
  };
  promise.then((s) => !s.ok && drop(), drop);
  return abortable(promise, signal);
}

export const askApi = {
  listAskConversations: (
    deviceId?: string,
    limit?: number,
    offset?: number,
    opts?: { skipCache?: boolean; timeoutMs?: number },
  ) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    if (limit !== undefined && limit !== null && limit > 0) {
      params.set("limit", String(limit));
    }
    if (offset !== undefined && offset !== null && offset >= 0) {
      params.set("offset", String(offset));
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AskConversationSummary[]>(`/api/ask/conversations${q}`, opts);
  },
  getAskConversation: (id: string, limit = 40, opts?: FetchOptions & { before?: number }) => {
    const params = new URLSearchParams();
    if (limit && limit > 0) params.set("limit", String(limit));
    if (opts?.before !== undefined && opts.before !== null) params.set("before", String(opts.before));
    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AskConversationDetail>(`/api/ask/conversations/${id}${qs}`, {
      skipCache: true,
      useEtag: true,
      dedupInflight: true,
      ...opts,
    });
  },
  updateAskConversation: (
    id: string,
    patch: Partial<{
      title: string;
      device_id: string;
      cwd: string;
      execution_mode: string;
      model: string;
      effort: string;
      project_id: string;
      session_id: string;
      worktree: boolean;
      source_device_id: string;
      compact_mode: boolean;
      pinned: boolean;
      config: ConversationConfig;
    }>,
  ) => {
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<{ ok: boolean; config?: ConversationConfig }>(`/api/ask/conversations/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).finally(() => {
      invalidateApiCache("/api/ask/conversations");
    });
  },
  deleteAskConversation: (id: string) => {
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<{ ok: boolean }>(`/api/ask/conversations/${id}`, { method: "DELETE" }).finally(() => {
      invalidateApiCache("/api/ask/conversations");
    });
  },
  compactAskConversation: (id: string, keepRecent = 4) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    return apiFetch<{
      ok: boolean;
      compacted: boolean;
      reason?: string;
      before_tokens: number;
      after_tokens: number;
      saved_tokens: number;
      compacted_turns?: number;
      kept_turns?: number;
      summary?: string;
      stats?: {
        estimated_tokens: number;
        raw_tokens?: number;
        budget_tokens: number;
        total_turns?: number;
        active_turns?: number;
        compacted_turns?: number;
        has_checkpoint?: boolean;
        checkpoint_summary?: string;
        updated_at?: string | null;
        compact_recommended?: boolean;
      };
    }>(`/api/ask/conversations/${encodeURIComponent(id)}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keep_recent: keepRecent }),
    });
  },
  resetAskConversationCompact: (id: string) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    return apiFetch<{ ok: boolean }>(`/api/ask/conversations/${encodeURIComponent(id)}/compact`, {
      method: "DELETE",
    });
  },
  handoffAskConversation: (
    id: string,
    body: {
      target_execution_mode: string;
      target_device_id?: string;
      target_model?: string;
      target_effort?: string;
      instruction?: string;
      max_recent_turns?: number;
      title?: string;
    },
  ) => {
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<ConversationHandoffResponse>(`/api/ask/conversations/${encodeURIComponent(id)}/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  },
  rewindAskConversation: (
    id: string,
    body: { keep_turns: number; restore_checkpoint_ref?: string; device_id?: string; cwd?: string },
  ) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<{
      ok: boolean;
      id: string;
      keep_turns: number;
      removed_turns: number;
      total_turns: number;
      checkpoint_restored: boolean;
      backup_ref?: string | null;
    }>(`/api/ask/conversations/${encodeURIComponent(id)}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    });
  },
  listAskRuns: (recentSeconds = 0, opts?: { force?: boolean; timeoutMs?: number }) =>
    listAskRunsShared(recentSeconds, opts),
  /** The conversation's run; rejects on a network error, or with AbortError once `signal` aborts. */
  getAskRunStatus: (convId: string, signal?: AbortSignal, opts?: { force?: boolean; timeoutMs?: number }) =>
    getAskRunStatusShared(convId, signal, opts),
  warmupAsk: () => apiFetch<{ warmed: boolean }>("/api/ask/warmup", { method: "POST" }),
  ensureConversationBySession: (body: {
    session_id: string;
    project_id?: string;
    execution_mode?: string;
    device_id?: string;
    cwd?: string;
    limit?: number;
  }) =>
    apiFetch<AskConversationDetail>("/api/ask/conversations/ensure-by-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  /** The task running for this user right now (any device); polled, so it carries no turns. */
  getRecentActiveConversation: () =>
    apiFetch<{
      id: string | null;
      title?: string;
      device_id?: string;
      execution_mode?: string;
      active_run?: boolean;
    }>("/api/ask/conversations/recent-active"),
  /** A follow-up nothing running can take: the server keeps it for the conversation's next message. */
  queueAskFollowUp: (convId: string, text: string) =>
    post<{ queued: boolean }>(`/api/ask/conversations/${encodeURIComponent(convId)}/followups`, { text }),
  withdrawAskFollowUp: (convId: string, text: string) =>
    apiFetch<{ removed: boolean }>(`/api/ask/conversations/${encodeURIComponent(convId)}/followups`, {
      method: "DELETE",
      body: JSON.stringify({ text }),
    }),
  /** The follow-ups waiting for the next message, oldest first; take hands them out once. */
  getAskFollowUps: (convId: string, take = false) =>
    fresh<{ items: Array<{ text: string; at?: number }> }>(
      `/api/ask/conversations/${encodeURIComponent(convId)}/followups${take ? "?take=true" : ""}`,
    ),
  cancelAskRun: (convId: string) =>
    apiFetch<{ status: string }>(`/api/ask/conversations/${convId}/cancel`, { method: "POST" }).finally(() =>
      forgetRunStatus(convId),
    ),
};
