import type {
  BacklinksResult,
  ConversationMeta,
  DailyDate,
  DailyDetail,
  DocumentDetail,
  DocumentSummary,
  MessagesResponse,
  ProjectSummary,
  SearchResult,
  SessionResumeCost,
  TimelineResponse,
  ToolDetail,
  ToolSummary,
} from "../api-types";
import { getApiBase } from "../server-endpoint";
import { dedupeFetch } from "../request-dedupe";
import { apiFetch } from "./http";

export const projectsApi = {
  getTools: () =>
    dedupeFetch(
      `get:${getApiBase()}/api/tools`,
      () => apiFetch<ToolSummary[]>("/api/tools"),
      5_000,
    ),
  getTool: (id: string) => apiFetch<ToolDetail>(`/api/tools/${id}`),
  getToolFiles: (id: string, category?: string, offset = 0, limit = 50) => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (category) params.set("category", category);
    return apiFetch<DocumentSummary[]>(`/api/tools/${id}/files?${params}`);
  },
  getDocument: (id: string, signal?: AbortSignal) =>
    apiFetch<DocumentDetail>(`/api/documents/${id}`, { signal, skipCache: !!signal, timeoutMs: 20000 }),
  getConversation: (id: string, signal?: AbortSignal) =>
    apiFetch<ConversationMeta>(`/api/conversations/${id}`, signal ? { signal, skipCache: true } : undefined),
  getMessages: (id: string, offset = 0, limit = 50) =>
    apiFetch<MessagesResponse>(`/api/conversations/${id}/messages?offset=${offset}&limit=${limit}`),
  getDailyDates: (days = 30) => {
    const tz = new Date().getTimezoneOffset();
    return apiFetch<DailyDate[]>(`/api/daily?days=${days}&tz_offset=${tz}`);
  },
  getDaily: (date: string) => {
    const tz = new Date().getTimezoneOffset();
    return apiFetch<DailyDetail>(`/api/daily/${date}?tz_offset=${tz}`);
  },
  search: (q: string, tool?: string, offset = 0, limit = 20, deviceId?: string) => {
    const params = new URLSearchParams({ q, offset: String(offset), limit: String(limit) });
    if (tool) params.set("tool", tool);
    if (deviceId) params.set("device_id", deviceId);
    return apiFetch<SearchResult>(`/api/search?${params}`);
  },
  getBacklinks: (docId: string) => apiFetch<BacklinksResult>(`/api/documents/${docId}/backlinks`),
  getProjectTimeline: (projectId: string, offset = 0, limit = 50, category?: string, order = "desc") => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit), order });
    if (category) params.set("category", category);
    return apiFetch<TimelineResponse>(`/api/projects/${projectId}/timeline?${params}`);
  },
  listProjects: (toolId?: string, deviceId?: string) => {
    const params = new URLSearchParams();
    if (toolId) params.set("tool_id", toolId);
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    const path = `/api/projects${q}`;
    return dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<ProjectSummary[]>(path),
      5_000,
    );
  },
  getProject: (projectId: string) => apiFetch<ProjectSummary>(`/api/projects/${projectId}`),
  getProjectConversations: (
    projectId: string,
    offset = 0,
    limit = 50,
    order = "desc",
    deviceId?: string,
    /** messagesPerSession keeps only each session's latest few (0 = all);
     *  artifacts=false skips the plan/task documents the session picker never shows */
    opts: { messagesPerSession?: number; artifacts?: boolean; skipCache?: boolean } = {},
  ) => {
    const params = new URLSearchParams({
      session_offset: String(offset),
      session_limit: String(limit),
      offset: String(offset),
      limit: String(limit),
      order,
    });
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    if (opts.messagesPerSession) params.set("max_messages_per_session", String(opts.messagesPerSession));
    if (opts.artifacts === false) params.set("artifacts", "false");
    const path = `/api/projects/${projectId}/conversations?${params}`;
    const keyPrefix = opts.skipCache ? "fresh" : "get";
    return dedupeFetch(
      `${keyPrefix}:${getApiBase()}${path}`,
      () =>
        apiFetch<{
          project: { id: string; slug: string; title: string; source_path: string };
          sessions: Array<{
            session_id: string;
            title: string;
            conversation_id: string;
            timestamp: string;
            message_count: number;
            file_size_bytes?: number;
            estimated_tokens?: number;
            compact_recommended?: boolean;
            resume?: SessionResumeCost | null;
            /** The device the session ran on, as the device list names it */
            device_id?: string | null;
            device_name?: string | null;
            messages?: Array<{
              role: string;
              content: string;
              timestamp?: string;
              raw_type?: string;
              subagent_name?: string;
            }>;
          }>;
          total_sessions: number;
        }>(path, opts.skipCache ? { skipCache: true, dedupInflight: true } : undefined),
      opts.skipCache ? 0 : 3_000,
    );
  },
  getSessionStats: (sessionId: string) =>
    apiFetch<{
      session_id: string;
      message_count: number;
      char_count: number;
      estimated_tokens: number;
      file_size_bytes: number;
      status: "normal" | "heavy" | "overflow_risk";
      compact_recommended: boolean;
      resume?: SessionResumeCost | Record<string, never>;
    }>(`/api/conversations/${encodeURIComponent(sessionId)}/stats`),
  compactConversation: (sessionId: string, newPrompt = "", recentTurns = 6) =>
    apiFetch<{
      session_id: string;
      title: string;
      checkpoint: string;
      injected_context: string;
      new_prompt_with_context: string;
    }>(`/api/conversations/${sessionId}/compact`, {
      method: "POST",
      body: JSON.stringify({ new_prompt: newPrompt, recent_turns: recentTurns }),
    }),
};
