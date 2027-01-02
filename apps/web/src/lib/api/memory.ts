import type {
  AgentBridgeConfigData,
  AgentBridgeTestResponse,
  AgentMissionItem,
  AgentRunSettings,
  AvatarGenerateResult,
  AvatarSettings,
  DailyLifeRhythm,
  EmbeddingTestResponse,
  GeminiCliKeyStatusResponse,
  GuardOverview,
  Json,
  LLMProfileResponse,
  LLMSettingsData,
  LLMTestRequest,
  LLMTestResponse,
  LLMUpdateRequest,
  ProactiveSettings,
  ProfileDraftStatus,
  ProfileState,
  ProfileVersion,
  PublicStats,
  RerankTestResponse,
  RetrievalSettingsResponse,
  RetrievalUpdateRequest,
  UserBlueprintData,
} from "../api-types";
import { apiFetch, fresh, invalidateProfileCache, post, put } from "./http";

export const TODOS_CHANGED_EVENT = "memento:todos-changed";

export function notifyTodosChanged(openCount?: number): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent(TODOS_CHANGED_EVENT, {
        detail: typeof openCount === "number" ? { openCount } : undefined,
      }),
    );
  } catch {
    // ignore in non-browser environments
  }
}

export const memoryApi = {
  // === Health, learning, evals ===
  getHealthOverview: () => fresh<Json>("/api/health/overview"),
  getEvals: () => fresh<Json>("/api/learning/evals"),
  /** Score retrieval now; rebuild first generates a new question set. */
  runEval: (rebuild = false) => post<Json>(`/api/learning/evals/run?rebuild=${rebuild}`),
  getReviews: () => fresh<Json>("/api/learning/reviews"),
  startReview: () => post<Json>("/api/learning/review"),
  /** {pending, accepted, dismissed, ...}: things the user keeps telling the AI. */
  getCorrections: () => fresh<Json>("/api/learning/corrections"),
  acceptCorrection: (id: string, opts: { statement?: string; general?: boolean } = {}) =>
    post(`/api/learning/corrections/${id}/accept`, {
      ...(opts.statement !== undefined ? { statement: opts.statement } : {}),
      ...(opts.general ? { general: true } : {}),
    }),
  dismissCorrection: (id: string) => post(`/api/learning/corrections/${id}/dismiss`),
  batchCorrections: (body: {
    action: "accept" | "dismiss";
    ids?: string[];
    min_times?: number;
    older_than_days?: number;
  }) => post<Json>("/api/learning/corrections/batch", body),
  /** Weekly learning eval: {latest, trend, regression, stale}. */
  getOutcomes: () => fresh<Json>("/api/learning/outcomes"),
  runOutcomes: () => post<Json>("/api/learning/outcomes/run"),
  /** Completion check: switch, per-device hook status, claims in the last 30 days. */
  getGuard: () => fresh<GuardOverview>("/api/learning/guard"),
  setGuard: (enabled: boolean) => put<{ enabled: boolean }>("/api/learning/guard", { enabled }),

  // === Skills ===
  /** {drafts, published, archived, counts, devices} */
  getSkills: () => fresh<Json>("/api/skills"),
  /** edits: title / description / body / slug / project. Editing a published skill ships a new version. */
  editSkill: (id: string, edits: Json) => put(`/api/skills/${id}`, edits),
  publishSkill: (id: string, edits: Json = {}) => post(`/api/skills/${id}/publish`, edits),
  /** action: dismiss | retire | restore | update/apply | update/discard */
  skillAction: (id: string, action: string) => post(`/api/skills/${id}/${action}`),
  batchPublishSkills: (body: { ids?: string[]; min_seen?: number; apply_updates?: boolean } = {}) =>
    post<Json>("/api/skills/batch/publish", body),
  batchDismissSkills: (body: { ids?: string[]; older_than_days?: number; max_seen?: number } = {}) =>
    post<Json>("/api/skills/batch/dismiss", body),

  // === Todos ===
  /** {open, closed, counts} */
  getTodos: () => fresh<Json>("/api/todos"),
  addTodo: (title: string, extra: { detail?: string; due?: string; project?: string } = {}) =>
    post("/api/todos", { title, ...extra }).then((res) => {
      notifyTodosChanged();
      return res;
    }),
  /** fields: title / detail / project / due ("" clears) / status (open | done | dropped) */
  updateTodo: (id: string, fields: Json) =>
    put(`/api/todos/${id}`, fields).then((res) => {
      notifyTodosChanged();
      return res;
    }),

  // === Push notifications ===
  getNotifySettings: () => fresh<Json>("/api/notify/settings"),
  updateNotifySettings: (fields: Json) => put("/api/notify/settings", fields),
  registerDeviceToken: (token: string, platform = "mobile") =>
    post("/api/notify/device-token", { token, platform }),
  sendTestNotification: () => post("/api/notify/test"),
  getNotificationFeed: (since?: string) =>
    fresh<Array<{ id: string; title: string; body: string; kind?: string; created_at: string; url?: string }>>(
      since ? `/api/notify/feed?since=${encodeURIComponent(since)}` : "/api/notify/feed",
    ),

  // === Memory tiers & dreaming ===
  getMemoryTiers: () => fresh<Json>("/api/memory/tiers"),
  getDreamJournals: (limit = 20, offset = 0) => fresh<Json>(`/api/memory/dreams?limit=${limit}&offset=${offset}`),
  getDreamJournal: (id: string) => apiFetch<Json>(`/api/memory/dreams/${id}`),
  triggerDream: (daysBack = 1, range: { start?: string; end?: string } = {}) =>
    post("/api/memory/dream", {
      days_back: daysBack,
      ...(range.start ? { start_date: range.start } : {}),
      ...(range.end ? { end_date: range.end } : {}),
    }),
  triggerDreamBackfill: (chunkDays = 3, maxChunks = 30) =>
    post("/api/memory/dream/backfill", { chunk_days: chunkDays, max_chunks: maxChunks, run_async: true }),
  getDreamBackfillStatus: () => fresh<Json>("/api/memory/dream/backfill/status"),
  bootstrapMemories: () => post("/api/memory/bootstrap"),
  reviveCoreMemory: (id: string) => post(`/api/memory/core/${id}/revive`),
  /** All core memories, including dormant and superseded ones. */
  getCoreMemories: () => fresh<Json[]>("/api/memory/core"),

  // === Profile, blueprint & persona ===
  getProfile: () => apiFetch<ProfileState>("/api/profile"),
  getUserBlueprint: (refresh = false) =>
    refresh
      ? fresh<UserBlueprintData>("/api/profile/blueprint?refresh=true")
      : apiFetch<UserBlueprintData>("/api/profile/blueprint"),
  setBlueprintSettings: (auto: boolean) =>
    apiFetch<{ auto: boolean }>("/api/profile/blueprint/settings", {
      method: "PUT",
      body: JSON.stringify({ auto }),
    }).finally(invalidateProfileCache),
  setProfilePitfallSettings: (enabled: boolean) =>
    apiFetch<{ enabled: boolean }>("/api/profile/pitfalls/settings", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }).finally(invalidateProfileCache),
  regenerateProfileDraft: () =>
    apiFetch<{ status: ProfileDraftStatus; draft: ProfileVersion | null }>("/api/profile/draft/regenerate", {
      method: "POST",
    }).finally(invalidateProfileCache),
  saveProfileDraft: (content: string) =>
    apiFetch<{ draft: ProfileVersion }>("/api/profile/draft", {
      method: "PUT",
      body: JSON.stringify({ content }),
    }).finally(invalidateProfileCache),
  discardProfileDraft: () =>
    apiFetch<{ status: string }>("/api/profile/draft", { method: "DELETE" }).finally(invalidateProfileCache),
  publishProfile: (content?: string) =>
    apiFetch<{ published: ProfileVersion }>("/api/profile/publish", {
      method: "POST",
      body: JSON.stringify(content === undefined ? {} : { content }),
    }).finally(invalidateProfileCache),
  rollbackProfile: (version: number) =>
    apiFetch<{ published: ProfileVersion; rolled_back_from: number }>("/api/profile/rollback", {
      method: "POST",
      body: JSON.stringify({ version }),
    }).finally(invalidateProfileCache),
  setProfileTargets: (deviceId: string, targets: string[]) =>
    apiFetch<{ device_id: string; targets: string[] }>(
      `/api/profile/devices/${encodeURIComponent(deviceId)}/targets`,
      { method: "PUT", body: JSON.stringify({ targets }) },
    ).finally(invalidateProfileCache),
  simulateProfile: (prompt: string, scenario?: string) =>
    apiFetch<{
      reply: string;
      triggered_dimension: "brain" | "communication" | "tech" | "execution" | "project" | "all";
      triggered_rule?: string;
      compliance_status: "pass" | "intercepted" | "adapted";
      latency_ms: number;
    }>("/api/profile/simulate", {
      method: "POST",
      body: JSON.stringify({ prompt, scenario }),
    }),
  // Digital Twin Cartoon Avatar API
  getAvatarSettings: () => fresh<AvatarSettings>("/api/profile/avatar"),
  saveAvatarSettings: (body: AvatarSettings) =>
    apiFetch<{ status: string; settings: AvatarSettings }>("/api/profile/avatar", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteAccount: (confirmation: string) =>
    apiFetch<{ success: boolean; message: string }>("/api/profile/account", {
      method: "DELETE",
      body: JSON.stringify({ confirmation }),
    }),
  generateAvatarFromPhoto: (body: { photo_data?: string; gender?: string; style_preference?: string }) =>
    apiFetch<AvatarGenerateResult>("/api/profile/avatar/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getPublicStats: () => apiFetch<PublicStats>("/api/public/stats"),

  // 24/7 Always-On Proactive Agent API
  getProactiveSettings: () => fresh<ProactiveSettings>("/api/proactive/settings"),
  updateProactiveSettings: (body: Partial<ProactiveSettings>) =>
    apiFetch<{ status: string; settings: ProactiveSettings }>("/api/proactive/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testMorningBrief: () =>
    apiFetch<{ status: string; message: string }>("/api/proactive/test-morning-brief", { method: "POST" }),
  testEveningReflection: () =>
    apiFetch<{ status: "ok" | "empty"; message: string }>("/api/proactive/test-evening-reflection", { method: "POST" }),

  // Custom User LLM API
  getLLMSettings: () => fresh<LLMProfileResponse>("/api/profile/llm"),
  updateLLMSettings: (body: LLMUpdateRequest) =>
    apiFetch<{ status: string; settings: LLMSettingsData }>("/api/profile/llm", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getAgentRunSettings: () => fresh<AgentRunSettings>("/api/profile/llm/agent"),
  updateAgentRunSettings: (body: { claude_memento_client?: boolean }) =>
    apiFetch<AgentRunSettings>("/api/profile/llm/agent", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getGeminiCliKey: () =>
    apiFetch<GeminiCliKeyStatusResponse>("/api/profile/llm/gemini-cli", {
      skipCache: true,
    }),
  saveGeminiCliKey: (apiKey: string) =>
    apiFetch<GeminiCliKeyStatusResponse>("/api/profile/llm/gemini-cli", {
      method: "PUT",
      body: JSON.stringify({ api_key: apiKey }),
      skipCache: true,
    }),
  deleteGeminiCliKey: () =>
    apiFetch<GeminiCliKeyStatusResponse>("/api/profile/llm/gemini-cli", {
      method: "DELETE",
      skipCache: true,
    }),
  testLLMConnection: (body: LLMTestRequest) =>
    apiFetch<LLMTestResponse>("/api/profile/llm/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  testAgentBridge: (body?: { agent_bridge?: Partial<AgentBridgeConfigData> }) =>
    apiFetch<AgentBridgeTestResponse>("/api/profile/llm/test-agent-bridge", {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  getRetrievalSettings: () => fresh<RetrievalSettingsResponse>("/api/profile/llm/retrieval"),
  updateRetrievalSettings: (body: RetrievalUpdateRequest) =>
    apiFetch<RetrievalSettingsResponse>("/api/profile/llm/retrieval", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testRerankConnection: (body: { provider?: string; api_url: string; api_key?: string; model?: string; timeout_ms?: number }) =>
    apiFetch<RerankTestResponse>("/api/profile/llm/retrieval/test-rerank", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  testEmbeddingConnection: (body: { api_mode: "openai" | "local"; api_url: string; api_key?: string; model?: string }) =>
    apiFetch<EmbeddingTestResponse>("/api/profile/llm/retrieval/test-embedding", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // 24/7 Autonomous Missions API
  getMissions: (status?: string) =>
    fresh<AgentMissionItem[]>(status ? `/api/missions?status=${encodeURIComponent(status)}` : "/api/missions"),
  getMissionDetail: (id: string) => fresh<AgentMissionItem>(`/api/missions/${id}`),
  createMission: (body: { title: string; goal: string; risk_level?: string; context?: unknown }) =>
    apiFetch<{ id: string; status: string; title: string }>("/api/missions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  approveMission: (id: string) =>
    apiFetch<{ status: string; message: string }>(`/api/missions/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  rejectMission: (id: string, reason?: string) =>
    apiFetch<{ status: string; message: string }>(`/api/missions/${id}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: reason || "用户驳回" }),
    }),

  // 24/7 Life Rhythm, Screen Time & AI Decision Advisor
  getLifeRhythm: (days = 7, tzOffset?: number) => {
    const tz = tzOffset !== undefined ? tzOffset : new Date().getTimezoneOffset();
    return fresh<DailyLifeRhythm[]>(`/api/life/rhythm?days=${days}&tz_offset=${tz}`);
  },
  syncLifeRhythm: (days = 7, tzOffset?: number) => {
    const tz = tzOffset !== undefined ? tzOffset : new Date().getTimezoneOffset();
    return apiFetch<{ status: string; synced_days: number; records: DailyLifeRhythm[] }>("/api/life/rhythm/sync", {
      method: "POST",
      body: JSON.stringify({ days, tz_offset: tz }),
    });
  },
  recordLifeRhythm: (body: {
    log_date?: string;
    wakeup_time?: string;
    bedtime?: string;
    sleep_hours?: number;
    app_usages: Array<{ name: string; minutes: number; category?: string }>;
  }) => apiFetch<{ status: string; id: string }>("/api/life/rhythm", { method: "POST", body: JSON.stringify(body) }),
  getLifeAdvice: (log_date?: string) =>
    apiFetch<{ status: string; advice: string }>(
      log_date ? `/api/life/rhythm/advice?log_date=${log_date}` : "/api/life/rhythm/advice",
      { method: "POST" },
    ),
  populateSampleLifeRhythm: () =>
    apiFetch<{ status: string; message: string; advice: string }>("/api/life/rhythm/sample", { method: "POST" }),
  clearLifeRhythms: (log_date?: string) =>
    apiFetch<{ status: string; deleted_count: number }>(
      log_date ? `/api/life/rhythm/clear?log_date=${log_date}` : "/api/life/rhythm/clear",
      { method: "POST" },
    ),
  parseScreenTimeImage: (image: string) =>
    apiFetch<{ status: string; log_date: string; apps_count: number; total_screen_minutes: number; apps: unknown[] }>(
      "/api/life/rhythm/parse-image",
      {
        method: "POST",
        body: JSON.stringify({ image }),
      },
    ),
};
