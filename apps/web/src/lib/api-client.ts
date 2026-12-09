export {
  DEFAULT_OFFICIAL_SERVER,
  DEFAULT_LOCAL_SERVER,
  getCustomServerUrl,
  setCustomServerUrl,
  getServerHistory,
  addServerToHistory,
  removeServerFromHistory,
  clearServerHistory,
  openServerSwitchModal,
  testServerConnection,
  getApiBase,
  isOwnUrl,
  authFetch,
  type ServerHistoryItem,
} from "./server-endpoint";
import { _getToken, authFetch, getApiBase, isServerSwitchingInProgress } from "./server-endpoint";
import { LruMap } from "./lru-map";

interface FetchOptions extends RequestInit {
  token?: string;
  skipCache?: boolean;
  timeoutMs?: number;
}

// In-flight GET deduplication: if the same URL is requested while a previous
// request is still pending, return the same Promise. Cleared on completion.
const _inflight = new Map<string, Promise<unknown>>();

// Short-lived response cache for idempotent GETs (60s), lives for the tab session.
const MAX_CACHE_ENTRIES = 300;
const _cache = new LruMap<string, { ts: number; data: unknown }>(MAX_CACHE_ENTRIES);
const CACHE_TTL_MS = 60_000;

// HTTP ETag cache for conditional GET requests (HTTP 304 Not Modified)
const MAX_ETAG_ENTRIES = 300;
const _etagCache = new LruMap<string, { etag: string; data: unknown }>(MAX_ETAG_ENTRIES);

function pruneExpiredCacheEntries(now: number) {
  for (const [k, entry] of _cache.entries()) {
    if (now - entry.ts >= CACHE_TTL_MS) {
      _cache.delete(k);
    } else {
      // LruMap preserves insertion/access order; break once non-expired entries are reached
      break;
    }
  }
}

// Monotonic invalidation epoch: any in-flight GET started before a mutation invalidates
// the cache must not write its pre-mutation response back into _cache / _etagCache.
let _cacheEpoch = 0;

export function seedApiEtagCache<T>(path: string, etag: string, data: T) {
  const base = getApiBase();
  const urlKey = `${base}${path}`;
  _etagCache.set(urlKey, { etag, data });
}

export function invalidateApiCache(prefix?: string) {
  _cacheEpoch += 1;
  if (!prefix) {
    _cache.clear();
    _etagCache.clear();
    _inflight.clear();
    return;
  }
  for (const k of _cache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _cache.delete(k);
  for (const k of _etagCache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _etagCache.delete(k);
  for (const k of _inflight.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _inflight.delete(k);
}

async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const { token, skipCache, timeoutMs, ...init } = opts;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string>),
  };
  // Public endpoints never attach Authorization and never redirect on 401.
  // Landing page + install bootstrap probes live here.
  const isPublic = path.startsWith("/api/public/");

  // Auto-attach JWT from localStorage (explicit token param takes priority,
  // except for public endpoints which never carry credentials).
  const jwt = isPublic ? undefined : (token || _getToken());
  if (jwt) {
    headers["Authorization"] = `Bearer ${jwt}`;
  }

  const base = getApiBase();
  const method = (init.method || "GET").toUpperCase();
  const fullUrl = `${base}${path}`;
  const cacheKey = method === "GET" && !skipCache ? fullUrl : null;

  if (cacheKey) {
    const hit = _cache.get(cacheKey);
    if (hit) {
      if (Date.now() - hit.ts < CACHE_TTL_MS) return hit.data as T;
      _cache.delete(cacheKey);
    }
    const pending = _inflight.get(cacheKey) as Promise<T> | undefined;
    if (pending) return pending;
  }

  const reqEpoch = _cacheEpoch;
  const etagEntry = method === "GET" ? _etagCache.get(fullUrl) : undefined;
  if (etagEntry?.etag && !headers["If-None-Match"]) {
    headers["If-None-Match"] = etagEntry.etag;
  }

  const run = (async () => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let signal = init.signal;
    if (timeoutMs && timeoutMs > 0) {
      const ctrl = new AbortController();
      if (init.signal) {
        if (init.signal.aborted) ctrl.abort(init.signal.reason);
        else init.signal.addEventListener("abort", () => ctrl.abort(init.signal?.reason), { once: true });
      }
      timer = setTimeout(() => ctrl.abort(new DOMException("Request timed out", "AbortError")), timeoutMs);
      signal = ctrl.signal;
    }
    let res: Response;
    try {
      res = await fetch(fullUrl, { ...init, headers, signal });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.status === 304 && etagEntry) {
      return etagEntry.data as T;
    }
    if (!res.ok) {
      if (res.status === 401 && typeof window !== "undefined" && !isPublic) {
        if (isServerSwitchingInProgress()) throw new Error("Unauthorized");
        const onAuthPage = window.location.pathname.startsWith("/auth/");
        const onLanding = window.location.pathname === "/";
        localStorage.removeItem("dr_token");
        if (!onAuthPage && !onLanding) window.location.href = "/auth/login";
        throw new Error("Unauthorized");
      }
      const text = await res.text().catch(() => "");
      throw new Error(`API ${res.status}: ${text}`);
    }
    const data = (await res.json()) as T;
    const resEtag = res.headers.get("etag") || res.headers.get("ETag");
    if (method === "GET" && reqEpoch === _cacheEpoch) {
      if (cacheKey) {
        const now = Date.now();
        pruneExpiredCacheEntries(now);
        _cache.set(cacheKey, { ts: now, data });
      }
      if (resEtag) {
        if (data && typeof data === "object") {
          (data as { _etag?: string })._etag = resEtag;
        }
        _etagCache.set(fullUrl, { etag: resEtag, data });
      }
    }
    return data;
  })();

  if (cacheKey) {
    _inflight.set(cacheKey, run);
    run.finally(() => {
      if (_inflight.get(cacheKey) === run) _inflight.delete(cacheKey);
    });
  }
  return run;
}

// --- Types ---

export interface ToolSummary {
  id: string;
  display_name: string;
  icon: string | null;
  total_files: number;
  total_size_bytes: number;
  last_sync_at: string | null;
}

export interface ToolDetail extends ToolSummary {
  categories: Record<string, number>;
}

export interface DocumentSummary {
  id: string;
  relative_path: string;
  category: string;
  content_type: string;
  title: string | null;
  file_size_bytes: number;
  synced_at: string;
  ai_summary?: string | null;
}

export interface DocumentDetail {
  id: string;
  tool_id: string;
  project_id: string | null;
  relative_path: string;
  category: string;
  content_type: string;
  title: string | null;
  content: string | null;
  content_hash: string;
  file_size_bytes: number;
  metadata: Record<string, unknown>;
  ai_summary: string | null;
  synced_at: string;
  created_at: string;
  updated_at: string | null;
}

export interface ConversationMeta {
  id: string;
  tool_id: string;
  title: string | null;
  relative_path: string;
  metadata: Record<string, unknown>;
  message_count: number;
  synced_at: string;
}

export interface ExportDiagnostics {
  step_count?: number;
  assistant_response_count?: number;
  assistant_thinking_count?: number;
  assistant_thinking_only_count?: number;
  assistant_fallback_count?: number;
  step_fetch_failed?: boolean;
  endpoint_count?: number;
  pb_shell_only?: boolean;
  generator_metadata_messages?: number;
  transcript_messages?: number;
  messages_truncated?: boolean;
  offline_vscdb_messages?: number;
  offline_vscdb_assistant_messages?: number;
  offline_vscdb_system_messages?: number;
  chat_export_messages?: number;
  chat_export_user_messages?: number;
  chat_export_action_messages?: number;
  offline_pb_transcript_messages?: number;
  offline_pb_messages?: number;
  offline_pb_total_messages?: number;
  offline_pb_string_count?: number;
  pb_file_present?: boolean;
  brain_file_count?: number;
  browser_recording_frame_count?: number;
  browser_recording_highlight_count?: number;
}

export interface ConversationMessage {
  id: number;
  line_number: number;
  message_type?: string | null;
  role: string | null;
  content: string;
  thinking?: string | null;
  tool_name?: string;
  tool_input?: string;
  status?: string | null;
  exit_code?: number | null;
  error?: string | null;
  raw_type?: string;
  metadata?: Record<string, unknown>;
  timestamp: string | null;
}

export interface MessagesResponse {
  total: number;
  offset: number;
  limit: number;
  messages: ConversationMessage[];
}

export interface DailyDate {
  date: string;
  document_count: number;
  tools?: string[];
}

export interface DailyDetail {
  date: string;
  total_documents: number;
  tools: Record<string, DocumentSummary[]>;
  summaries: { id: string; tool_id: string | null; title: string; summary: string; highlights: unknown }[];
}

export interface SearchResult {
  query: string;
  total: number;
  offset: number;
  limit: number;
  /** True when BGE-M3 vector results were fused in. False = keyword-only
   *  (embedding server down, deep page, or semantic explicitly disabled). */
  semantic_used?: boolean;
  results: SearchHit[];
}

export interface SearchHit {
  id: string;
  tool_id: string;
  relative_path: string;
  category: string;
  title: string | null;
  snippet: string;
  file_size_bytes: number;
  synced_at: string;
  /** Matched by meaning rather than literal text. */
  matched_semantically?: boolean;
}

// Remote device task — work dispatched to a collector on one of your machines
export interface DeviceTask {
  id: string;
  device_id: string;
  action: string;
  payload: Record<string, unknown> | null;
  status: "queued" | "running" | "succeeded" | "failed" | "timeout" | "cancelled";
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  error: string | null;
  timeout_seconds: number;
  created_at: string | null;
  dispatched_at: string | null;
  finished_at: string | null;
  /** Risky operations the agent performed (pushed to the phone). */
  alerts?: { label: string; detail: string; tool: string; at?: string; level?: "critical" | "danger" | "warn" }[];
}

// Collaborative tasks (server/services/plan_service.py)
export type PlanStatus = "planning" | "ready" | "running" | "integrating" | "succeeded" | "failed" | "cancelled";
export type PlanStepStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled" | "skipped";

export interface PlanStepAttempt {
  attempt: number;
  device_id: string;
  device_name?: string | null;
  agent: string;
  model?: string | null;
  task_id?: string | null;
  error?: string | null;
  error_type?: string | null;
  status?: string | null;
  at?: string | null;
}

export interface PlanStep {
  id: string;
  kind: "work" | "review";
  title: string;
  prompt: string;
  acceptance: string;
  depends_on: string[];
  agent: string;
  device_id: string;
  device_name: string;
  model: string;
  status: PlanStepStatus;
  attempts: number;
  history: PlanStepAttempt[];
  task_id: string | null;
  result: string | null;
  error: string | null;
  workspace: { status: string; branch?: string | null; patch_path?: string | null; files?: number; error?: string | null } | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface AgentPlan {
  id: string;
  title: string;
  goal: string;
  status: PlanStatus;
  auto_start: boolean;
  cwd: string | null;
  source_device_id: string | null;
  project_id: string | null;
  options: Record<string, unknown>;
  plan_note: string | null;
  summary: string | null;
  error: string | null;
  step_counts: Partial<Record<PlanStepStatus, number>>;
  step_total: number;
  created_at: string | null;
  updated_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  /** Who takes part, decided when the plan was made: one row per device, agent and model. */
  roster?: PlanRosterRow[];
  steps?: PlanStep[];
}

export interface PlanRosterRow {
  device_id: string;
  device_name: string;
  agent: string;
  model: string;
  steps: string[];
}

/** options.excluded_models: models left out when planning, for quota (or not on the account). */
export interface PlanExcludedModel {
  agent: string;
  model: string;
  reason: string;
  devices: string[];
}

export interface CreatePlanInput {
  goal: string;
  title?: string;
  cwd?: string | null;
  source_device_id?: string | null;
  auto_start?: boolean;
  review?: boolean;
  max_parallel?: number;
}

export interface DeviceSummary {
  id: string;
  name: string;
  device_id: string;
  collector_version: string | null;
  last_heartbeat: string | null;
  online?: boolean;
  document_count: number;
  /** ACP agents installed there (opencode, gemini, cursor, kiro, copilot) */
  acp_agents?: string[];
}

// Backlinks — knowledge-graph derived "what else discussed this?"
export interface BacklinksResult {
  entities: { id: string; name: string; type: string }[];
  related_documents: {
    id: string;
    title: string;
    relative_path: string;
    tool_id: string;
    category: string;
    synced_at: string | null;
    shared_entities: number;
  }[];
}

// Timeline
interface TimelinePreviewMessage {
  role: string;
  content: string;
  tool_name?: string;
  timestamp: string | null;
}

interface TimelineArtifact {
  id: string;
  title: string;
  doc_type: string;
  content_preview: string | null;
  file_size_bytes: number;
}

interface TimelineConversation {
  id: string;
  title: string;
  message_count: number;
  preview_messages: TimelinePreviewMessage[];
  file_size_bytes: number;
}

interface TimelineEvent {
  // Common
  type: string; // "session" (grouped) or category name (standalone)
  tool_id: string;
  tool_name: string;
  title?: string;
  timestamp: string;
  // Session-grouped events
  session_id?: string;
  conversation?: TimelineConversation;
  artifacts?: TimelineArtifact[];
  // Standalone events (non-session)
  id?: string;
  relative_path?: string;
  content_type?: string;
  ai_summary?: string | null;
  file_size_bytes?: number;
  preview_messages?: TimelinePreviewMessage[];
  message_count?: number;
  content_preview?: string;
}

export interface TimelineResponse {
  project: {
    id: string;
    slug: string;
    title: string;
    tool_id: string;
    source_path: string;
  };
  total: number;
  offset: number;
  limit: number;
  events: TimelineEvent[];
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  user_id: string;
  role: string;
}

export interface UserInfo {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  collector_token?: string | null;
  avatar_url?: string | null;
}

// --- API functions ---

export interface PublicStats {
  total_documents: number;
  total_messages: number;
  total_devices: number;
  total_tools: number;
}

// --- Resident profile (persona) ---

export interface ProfileVersion {
  id: string;
  status: "draft" | "published";
  version: number | null;
  content: string;
  stats: {
    edited_by_user?: boolean;
    memories?: number;
    user_voice?: { kept: number; corrections: number };
  };
  updated_at: string | null;
  published_at: string | null;
}

export type ProfileDraftStatus =
  | "updated" | "no_llm" | "user_editing" | "no_input" | "llm_failed" | "same_as_published";

export interface ProfileDevice {
  device_id: string;
  name: string;
  online: boolean;
  targets: string[];
  status: { version?: number | null; results?: Record<string, string>; reported_at?: string };
  /** Pitfalls the nightly review saw hit again on this device lately, as its profile carries them. */
  pitfalls?: DevicePitfall[];
}

export interface DevicePitfall {
  id: string;
  /** The line in the profile: "【project】title：fix". */
  line: string;
  hits: number;
  last: string;
}

export interface UserBlueprintData {
  user_name: string;
  hash: string;
  generated_at: string;
  disciplines: {
    id: string;
    name: string;
    en_name: string;
    description: string;
    evidence: string[];
    projects: string[];
    score: number;
  }[];
  business_domains: {
    id: string;
    name: string;
    scenarios: string;
    projects: string[];
    evidence: string[];
    score: number;
  }[];
  projects: {
    name: string;
    path: string;
    /** One-line description from the knowledge graph (rules, paths and git state taken out). */
    summary?: string;
    /** Discipline id the project is classified under. */
    primary_field?: string | null;
    tech_stack: string[];
    subsystems_count: number;
    models_count: number;
    routes_count: number;
    subsystems_preview: string[];
    branch: string;
    /** False when no device has uploaded a code blueprint (CODE_BLUEPRINT.md, PROJECT_BLUEPRINT.md before) for it: the counts are unknown, not 0. */
    has_blueprint?: boolean;
  }[];
  tech_radar: Record<string, { label: string; items: string[] }>;
  philosophy: Record<string, string[]>;
  devices: { name: string; platform: string; online: boolean }[];
  mermaid_topology: string;
  markdown: string;
}

export interface ProfileState {
  published: ProfileVersion | null;
  draft: ProfileVersion | null;
  history: { version: number; published_at: string | null }[];
  targets: string[];
  devices: ProfileDevice[];
  user_blueprint?: UserBlueprintData | null;
  /** Devices keep the code blueprint (CODE_BLUEPRINT.md) and its git hooks in local repos (default on). */
  blueprint_auto?: boolean;
  /** Each device's profile lists the pitfalls hit again on it in the last 30 days (default on). */
  pitfalls_auto?: boolean;
}

export interface AvatarSettings {
  is_initialized: boolean;
  gender: "male" | "female" | "agent";
  style: string;
  preset_id: string;
  nickname: string;
  avatar_url?: string;
  custom_photo_url?: string;
  theme_color: string;
  outfit_color: string;
  features: string[];
  updated_at?: string;
}

export interface AvatarGenerateResult {
  status: string;
  gender: "male" | "female" | "agent";
  style: string;
  preset_id: string;
  nickname: string;
  features: string[];
  theme_color: string;
  outfit_color: string;
  custom_photo_url?: string;
  analysis_summary: string;
  latency_ms: number;
}

function _invalidateProfile() {
  invalidateApiCache(`${getApiBase()}/api/profile`);
}

type Json = Record<string, unknown>;

/** A GET that skips the short-lived cache (status pages the user refreshes). */
export interface GuardOverview {
  enabled: boolean;
  tools: string[];
  days: number;
  devices: { id: string; name: string; tools: string[]; results: Record<string, string>; reported_at: string | null }[];
  stats: {
    claims: number;
    verified: number;
    disclosed: number;
    blocked: number;
    followups: number;
    checked_after: number;
    disclosed_after: number;
    deploy_claims: number;
    unchecked_rate: number | null;
    per_tool: Record<string, number>;
  };
  recent: {
    tool: string;
    device: string | null;
    outcome: string;
    blocked: boolean;
    followup: boolean;
    deploy: boolean;
    claim: string | null;
    check: string | null;
    cwd: string | null;
    at: string;
  }[];
}

function fresh<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  invalidateApiCache(`${getApiBase()}${path}`);
  return apiFetch<T>(path, { skipCache: true, ...opts });
}

/** GET /api/ask/conversations/{id}/run: `ok` false when the server couldn't be asked (no network yet,
 * its trouble), `run` null when it holds none (404). */
export interface AskRunStatus {
  ok: boolean;
  run: (AskRunSummary & { images?: string[] }) | null;
}

// Coming back to the page asks for the same run status from several places at once (the open
// conversation's watchdog and loader, the runs monitor, the history drawer, the push connection coming
// back up), spread over a second or more on a phone: within this long they share one request. What
// changes a run (a pushed ask_run, one started or stopped here) forgets it first.
const RUN_STATUS_SHARE_MS = 2_000;
let _runsShared: { at: number; recent: number; promise: Promise<AskRunSummary[]> } | null = null;
const _runShared = new Map<string, { at: number; promise: Promise<AskRunStatus> }>();

/** The next ask for the run list and this conversation's run (every one's, without an id) goes to the server. */
export function forgetRunStatus(conversationId?: string): void {
  _runsShared = null;
  if (conversationId) _runShared.delete(conversationId);
  else _runShared.clear();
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

/** Runs going, and those finished in the last `recentSeconds`. A shared answer may reach further back. */
function listAskRunsShared(recentSeconds: number, opts?: { force?: boolean; timeoutMs?: number }): Promise<AskRunSummary[]> {
  const now = Date.now();
  const shared = _runsShared;
  if (!opts?.force && shared && shared.recent >= recentSeconds && now - shared.at < RUN_STATUS_SHARE_MS) return shared.promise;
  const promise = fresh<AskRunSummary[]>(`/api/ask/runs${recentSeconds > 0 ? `?recent=${recentSeconds}` : ""}`, {
    timeoutMs: opts?.timeoutMs ?? RESUME_FETCH_TIMEOUT_MS,
  });
  const entry = { at: now, recent: recentSeconds, promise };
  _runsShared = entry;
  // A failure isn't shared: the next ask tries again
  promise.catch(() => {
    if (_runsShared === entry) _runsShared = null;
  });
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

const post = <T = Json>(path: string, body?: unknown) =>
  apiFetch<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T = Json>(path: string, body: unknown) => apiFetch<T>(path, { method: "PUT", body: JSON.stringify(body) });

export const api = {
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
  batchCorrections: (body: { action: "accept" | "dismiss"; ids?: string[]; min_times?: number; older_than_days?: number }) =>
    post<Json>("/api/learning/corrections/batch", body),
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
    post("/api/todos", { title, ...extra }),
  /** fields: title / detail / project / due ("" clears) / status (open | done | dropped) */
  updateTodo: (id: string, fields: Json) => put(`/api/todos/${id}`, fields),

  // === Devices ===
  getDevices: () => apiFetch<DeviceSummary[]>("/api/devices"),
  /** The device list straight from the server (who is online changes by the second; the 60 s cache would hide it). */
  getDevicesFresh: () => fresh<DeviceSummary[]>("/api/devices"),

  // === Push notifications ===
  getNotifySettings: () => fresh<Json>("/api/notify/settings"),
  updateNotifySettings: (fields: Json) => put("/api/notify/settings", fields),
  registerDeviceToken: (token: string, platform = "mobile") =>
    post("/api/notify/device-token", { token, platform }),
  sendTestNotification: () => post("/api/notify/test"),
  getNotificationFeed: (since?: string) =>
    fresh<Array<{ id: string; title: string; body: string; kind?: string; created_at: string; url?: string }>>(
      since ? `/api/notify/feed?since=${encodeURIComponent(since)}` : "/api/notify/feed"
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

  getProfile: () => apiFetch<ProfileState>("/api/profile"),
  getUserBlueprint: (refresh = false) =>
    refresh
      ? fresh<UserBlueprintData>("/api/profile/blueprint?refresh=true")
      : apiFetch<UserBlueprintData>("/api/profile/blueprint"),
  setBlueprintSettings: (auto: boolean) =>
    apiFetch<{ auto: boolean }>("/api/profile/blueprint/settings", {
      method: "PUT", body: JSON.stringify({ auto }),
    }).finally(_invalidateProfile),
  setProfilePitfallSettings: (enabled: boolean) =>
    apiFetch<{ enabled: boolean }>("/api/profile/pitfalls/settings", {
      method: "PUT", body: JSON.stringify({ enabled }),
    }).finally(_invalidateProfile),
  regenerateProfileDraft: () =>
    apiFetch<{ status: ProfileDraftStatus; draft: ProfileVersion | null }>(
      "/api/profile/draft/regenerate", { method: "POST" },
    ).finally(_invalidateProfile),
  saveProfileDraft: (content: string) =>
    apiFetch<{ draft: ProfileVersion }>("/api/profile/draft", {
      method: "PUT", body: JSON.stringify({ content }),
    }).finally(_invalidateProfile),
  discardProfileDraft: () =>
    apiFetch<{ status: string }>("/api/profile/draft", { method: "DELETE" }).finally(_invalidateProfile),
  publishProfile: (content?: string) =>
    apiFetch<{ published: ProfileVersion }>("/api/profile/publish", {
      method: "POST", body: JSON.stringify(content === undefined ? {} : { content }),
    }).finally(_invalidateProfile),
  setProfileTargets: (deviceId: string, targets: string[]) =>
    apiFetch<{ device_id: string; targets: string[] }>(
      `/api/profile/devices/${encodeURIComponent(deviceId)}/targets`,
      { method: "PUT", body: JSON.stringify({ targets }) },
    ).finally(_invalidateProfile),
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
  testLLMConnection: (body: LLMTestRequest) =>
    apiFetch<LLMTestResponse>("/api/profile/llm/test", {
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
    apiFetch<{ status: string; advice: string }>(log_date ? `/api/life/rhythm/advice?log_date=${log_date}` : "/api/life/rhythm/advice", {
      method: "POST",
    }),
  populateSampleLifeRhythm: () =>
    apiFetch<{ status: string; message: string; advice: string }>("/api/life/rhythm/sample", { method: "POST" }),
  clearLifeRhythms: (log_date?: string) =>
    apiFetch<{ status: string; deleted_count: number }>(log_date ? `/api/life/rhythm/clear?log_date=${log_date}` : "/api/life/rhythm/clear", {
      method: "POST",
    }),
  parseScreenTimeImage: (image: string) =>
    apiFetch<{ status: string; log_date: string; apps_count: number; total_screen_minutes: number; apps: unknown[] }>("/api/life/rhythm/parse-image", {
      method: "POST",
      body: JSON.stringify({ image }),
    }),

  getTools: () => apiFetch<ToolSummary[]>("/api/tools"),
  getTool: (id: string) => apiFetch<ToolDetail>(`/api/tools/${id}`),
  getToolFiles: (id: string, category?: string, offset = 0, limit = 50) => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (category) params.set("category", category);
    return apiFetch<DocumentSummary[]>(`/api/tools/${id}/files?${params}`);
  },
  getDocument: (id: string) => apiFetch<DocumentDetail>(`/api/documents/${id}`),
  getConversation: (id: string) => apiFetch<ConversationMeta>(`/api/conversations/${id}`),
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
  // === Remote device tasks ===
  listDeviceTasks: (deviceId?: string, status?: string, limit = 50) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (deviceId) p.set("device_id", deviceId);
    if (status) p.set("status", status);
    return apiFetch<DeviceTask[]>(`/api/tasks?${p}`);
  },
  getDeviceTask: (taskId: string) => apiFetch<DeviceTask>(`/api/tasks/${taskId}`),
  dispatchDeviceTask: (
    deviceId: string,
    action: "shell" | "agent",
    payload: Record<string, unknown>,
    timeoutSeconds = 7200
  ) =>
    apiFetch<DeviceTask>(`/api/tasks/dispatch/${deviceId}`, {
      method: "POST",
      body: JSON.stringify({ action, payload, timeout_seconds: timeoutSeconds }),
    }),
  cancelDeviceTask: (taskId: string) =>
    apiFetch<DeviceTask>(`/api/tasks/${taskId}/cancel`, { method: "POST" }),
  listPlans: () => apiFetch<AgentPlan[]>("/api/plans", { skipCache: true }),
  getPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}`, { skipCache: true }),
  createPlan: (input: CreatePlanInput) =>
    apiFetch<AgentPlan>("/api/plans", { method: "POST", body: JSON.stringify(input) }),
  startPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/start`, { method: "POST" }),
  cancelPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/cancel`, { method: "POST" }),
  replan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/replan`, { method: "POST" }),
  editPlanSteps: (planId: string, steps: Partial<PlanStep>[]) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps`, { method: "PUT", body: JSON.stringify({ steps }) }),
  retryPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/retry`, { method: "POST" }),
  cancelPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/cancel`, { method: "POST" }),
  getBacklinks: (docId: string) =>
    apiFetch<BacklinksResult>(`/api/documents/${docId}/backlinks`),
  register: (email: string, password: string, name?: string, inviteCode?: string) =>
    apiFetch<UserInfo>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, name, invite_code: inviteCode }),
    }),
  getRegistrationMode: () =>
    apiFetch<{ mode: "open" | "invite_only" | "closed"; has_any_user: boolean; github_enabled: boolean; sso_enabled?: boolean; sso_name?: string; password_login?: boolean }>("/api/auth/registration-mode"),
  login: (email: string, password: string) =>
    apiFetch<TokenResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  getMe: (token: string) => apiFetch<UserInfo>("/api/auth/me", { token }),
  updateProfile: (token: string, data: { name?: string | null; avatar_url?: string | null }) =>
    apiFetch<UserInfo>("/api/auth/me", {
      method: "PATCH",
      token,
      body: JSON.stringify(data),
    }),
  uploadAvatar: async (token: string, file: File): Promise<UserInfo> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/auth/me/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      let msg = txt;
      try {
        const parsed = JSON.parse(txt);
        if (parsed.detail) msg = parsed.detail;
      } catch { /* fallback to txt */ }
      throw new Error(msg);
    }
    return await res.json();
  },
  deleteAvatar: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/avatar", { method: "DELETE", token }),
  refreshToken: (token: string) =>
    apiFetch<TokenResponse>("/api/auth/refresh", { method: "POST", token }),
  getWechatTicket: () => apiFetch<{ ticket: string; expires_in: number }>("/api/auth/wechat/ticket", { skipCache: true }),
  pollWechatTicket: (ticket: string) =>
    apiFetch<{
      status: "pending" | "success" | "expired" | "not_found" | "registration_closed" | "account_disabled";
      access_token?: string;
      user_id?: string;
      role?: string;
      detail?: string;
    }>(`/api/auth/wechat/poll?ticket=${encodeURIComponent(ticket)}`, { skipCache: true }),
  // === Account-level backup/restore ===
  //
  // exportData hits a binary endpoint so we go around apiFetch's
  // JSON-only flow: fresh fetch with the Bearer header, response.blob()
  // to get the .zip body, then trigger a download via a hidden <a>.
  //
  // importData uploads a multipart body — also off the apiFetch path
  // because that helper hardcodes Content-Type: application/json.
  exportData: async (token: string, includeLogs: boolean): Promise<{ blob: Blob; filename: string; counts: string }> => {
    const url = `${getApiBase()}/api/data/export?include_access_logs=${includeLogs ? "true" : "false"}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Export failed: HTTP ${res.status} ${await res.text()}`);
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="?([^";]+)"?/i);
    const filename = m?.[1] ?? `memento-export-${new Date().toISOString().slice(0, 10)}.zip`;
    return {
      blob: await res.blob(),
      filename,
      counts: res.headers.get("X-Memento-Counts") || "",
    };
  },
  importData: async (token: string, file: File): Promise<{
    ok: boolean;
    machine_id: string;
    counts: Record<string, number>;
    warnings: string[];
  }> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/data/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Import failed: HTTP ${res.status} ${txt}`);
    }
    return await res.json();
  },
  rotateCollectorToken: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/rotate-collector-token", { method: "POST", token }),
  getProjectTimeline: (projectId: string, offset = 0, limit = 50, category?: string, order = "desc") => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit), order });
    if (category) params.set("category", category);
    return apiFetch<TimelineResponse>(`/api/projects/${projectId}/timeline?${params}`);
  },
  listAskConversations: (deviceId?: string, limit?: number, offset?: number, opts?: { skipCache?: boolean; timeoutMs?: number }) => {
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
  getAskConversation: (id: string, limit?: number, opts?: FetchOptions & { before?: number }) => {
    const params = new URLSearchParams();
    if (limit && limit > 0) params.set("limit", String(limit));
    if (opts?.before !== undefined && opts.before !== null) params.set("before", String(opts.before));
    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AskConversationDetail>(
      `/api/ask/conversations/${id}${qs}`,
      { skipCache: true, ...opts }
    );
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
    }>
  ) => {
    // Bust both list (/api/ask/conversations?limit=...) and detail (/api/ask/conversations/:id) caches
    // before AND after the PATCH so neither pre-PATCH cache hits nor mid-PATCH list fetches leave stale pin/title state.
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
    invalidateApiCache(`/api/ask/conversations`);
    return apiFetch<ConversationHandoffResponse>(
      `/api/ask/conversations/${encodeURIComponent(id)}/handoff`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  },
  rewindAskConversation: (
    id: string,
    body: { keep_turns: number; restore_checkpoint_ref?: string; device_id?: string; cwd?: string },
  ) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    invalidateApiCache(`/api/ask/conversations`);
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
  restoreGitCheckpoint: (body: {
    device_id: string;
    cwd: string;
    target_ref: string;
  }) =>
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
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  /** Pull requests of the repo at `cwd` on the device (through its signed-in gh). */
  listPullRequests: (body: { device_id: string; cwd: string; state?: "open" | "closed" | "merged" | "all" }) =>
    apiFetch<{ prs: PullRequestSummary[] }>("/api/git/prs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  getPullRequest: (body: { device_id: string; cwd: string; number: number }) =>
    apiFetch<PullRequestDetail>("/api/git/pr", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  mergePullRequest: (body: { device_id: string; cwd: string; number: number; method?: "rebase" | "squash" | "merge"; delete_branch?: boolean }) =>
    apiFetch<{ ok: boolean; method: string; output: string }>("/api/git/pr/merge", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  watchPullRequestChecks: (body: { device_id: string; cwd: string; number: number }) =>
    apiFetch<{ ok: boolean }>("/api/git/pr/watch-checks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  getPullRequestCheckLogs: (body: { device_id: string; cwd: string; check_url?: string; head_branch?: string; check_name?: string }) =>
    apiFetch<{ ok: boolean; run_id: string; job_id: string | null; check_name: string | null; log: string; truncated: boolean }>("/api/git/pr/check-logs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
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
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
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
    apiFetch<{ ok: boolean; summary?: string; commit_sha?: string; cleaned?: boolean; error?: string }>("/api/git/worktree/merge", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  cleanupWorktree: (body: {
    device_id: string;
    worktree_path: string;
    repo_root?: string;
    branch?: string;
    delete_branch?: boolean;
    conversation_id?: string;
  }) =>
    apiFetch<{ ok: boolean; removed?: boolean; branch_deleted?: boolean; error?: string }>("/api/git/worktree/cleanup", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  listWorkspaceFiles: (body: { device_id: string; cwd: string }) =>
    apiFetch<{ ok: boolean; cwd: string; files: string[]; truncated: boolean }>("/api/git/files/list", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  readWorkspaceFile: (body: { device_id: string; cwd: string; path: string }) =>
    apiFetch<{ ok: boolean; path: string; binary: boolean; size: number; content: string }>("/api/git/files/read", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  writeWorkspaceFile: (body: { device_id: string; cwd: string; path: string; content: string }) =>
    apiFetch<{ ok: boolean; path: string; size: number }>("/api/git/files/write", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  /** The user's model writes the commit message and a PR title / description for the device's changes. */
  suggestGitMessage: (body: { device_id: string; cwd: string; files?: string[]; base_ref?: string; target_ref?: string }) =>
    apiFetch<{ message: string; pr_title: string; pr_body: string; branch?: string }>("/api/git/suggest-message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  listAskRuns: (recentSeconds = 0, opts?: { force?: boolean; timeoutMs?: number }) => listAskRunsShared(recentSeconds, opts),
  /** The conversation's run; rejects on a network error, or with AbortError once `signal` aborts. */
  getAskRunStatus: (convId: string, signal?: AbortSignal, opts?: { force?: boolean; timeoutMs?: number }) =>
    getAskRunStatusShared(convId, signal, opts),
  warmupAsk: () =>
    apiFetch<{ warmed: boolean }>("/api/ask/warmup", { method: "POST" }),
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
  listProjects: (toolId?: string, deviceId?: string) => {
    const params = new URLSearchParams();
    if (toolId) params.set("tool_id", toolId);
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<ProjectSummary[]>(`/api/projects${q}`);
  },
  getProject: (projectId: string) =>
    apiFetch<ProjectSummary>(`/api/projects/${projectId}`),
  getProjectConversations: (
    projectId: string,
    offset = 0,
    limit = 50,
    order = "desc",
    deviceId?: string,
    /** messagesPerSession keeps only each session's latest few (0 = all);
     *  artifacts=false skips the plan/task documents the session picker never shows */
    opts: { messagesPerSession?: number; artifacts?: boolean } = {},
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
    return apiFetch<{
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
    }>(`/api/projects/${projectId}/conversations?${params}`);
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

  getAgentCapabilities: (tool: string, deviceId?: string, forceRefresh?: boolean) => {
    const params = new URLSearchParams({ tool });
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    if (forceRefresh) {
      params.set("fresh", "1");
    }
    return apiFetch<AgentCapabilities>(`/api/ask/capabilities?${params}`, { skipCache: forceRefresh });
  },

  getAgentQuotas: (deviceId?: string, opts?: { skipCache?: boolean }) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AgentQuotasResponse>(`/api/agent/quotas${q}`, opts?.skipCache ? { skipCache: true } : undefined);
  },

  refreshAgentQuotas: (deviceId?: string) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AgentQuotasResponse>(`/api/agent/quotas/refresh${q}`, { method: "POST" });
  },
};

interface QuotaModelItem {
  label: string;
  model_id: string;
  remaining_fraction?: number | null;
  remaining_percent?: number | null;
  status_text?: string;
  reset_time?: string;
}

export interface ToolQuotaInfo {
  tool: "antigravity" | "claude_code" | "codex" | "workbuddy";
  name: string;
  available: boolean;
  logged_in?: boolean;
  account_email?: string;
  account_name?: string;
  plan_name?: string;
  tier?: string;
  quota_type?: "percentage" | "dynamic_rate_limit" | "token_payg" | "unlimited" | "gateway";
  quota_desc?: string;
  probe_source?: string;
  remaining_percent?: number | null;
  reset_time?: string | null;
  models?: QuotaModelItem[];
  /** Models out of quota on the device (守护进程自动换别的模型), until they reset. */
  limited_models?: LimitedModelInfo[];
  /** The model the agent runs when given none, as its last run named it. */
  default_model?: string;
  error?: string;
  details?: ToolQuotaDetails;
}

/** What a device reports beside the headline numbers; each agent fills in its own part. */
export interface ToolQuotaDetails {
  five_hour_utilization?: number | null;
  five_hour_resets_at?: string | null;
  seven_day_utilization?: number | null;
  seven_day_resets_at?: string | null;
  severity?: string;
  gateway_online?: boolean;
  gateway_alive?: boolean;
  custom_gateway?: boolean | string;
  /** Google's agy CLI: each group's limits, shared by the models in it */
  quota_groups?: Array<{ name: string; buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }> }>;
  available_prompt_credits?: number | null;
  monthly_prompt_credits?: number | null;
  available_flow_credits?: number | null;
  monthly_flow_credits?: number | null;
  [field: string]: unknown;
}

export interface LimitedModelInfo {
  family: string;
  model: string;
  until: string;
  message: string;
}

export interface AgentQuotasResponse {
  device_id?: string;
  device_name?: string;
  timestamp: string;
  updated_at?: string;
  is_fallback?: boolean;
  device_online?: boolean;
  stale?: boolean;
  stale_reason?: string;
  refreshed?: boolean;
  tools: {
    antigravity?: ToolQuotaInfo;
    claude_code?: ToolQuotaInfo;
    codex?: ToolQuotaInfo;
    workbuddy?: ToolQuotaInfo;
  };
}

export interface AgentModelOption {
  id: string;
  name: string;
  desc?: string;
  is_default?: boolean;
}

/** What continuing a Claude Code session from Memento costs, read from its own transcript. */
/** How memento runs the user's coding agents. */
export interface AgentRunSettings {
  /** Claude Code runs under memento's own client name; false = `claude -p`'s sdk-cli */
  claude_memento_client: boolean;
}

export interface SessionResumeCost {
  /** Context the next step carries (the latest request's input + cache tokens) */
  context_tokens: number;
  /** Above the server's MEMENTO_SESSION_HEAVY_TOKENS: resume from a compacted snapshot instead */
  heavy: boolean;
  /** "VS Code" / "终端" / "Memento" */
  last_client: string | null;
  minutes_since_activity: number | null;
  /** Another client used it within the hour: its prompt cache isn't Memento's, the next step re-caches everything */
  /** Unused for over an hour: the prompt cache has expired */
  cache_cold: boolean;
}

export interface AgentEffortOption {
  id: string;
  name: string;
  desc?: string;
}

export interface AgentCapabilities {
  tool: string;
  models: AgentModelOption[];
  default_model: string;
  supports_effort: boolean;
  default_effort: string;
  effort_options: AgentEffortOption[];
}

/** A device a project lives on, with the project's folder there. */
export interface ProjectDevice {
  device_id: string;
  name: string;
  source_path: string;
  document_count: number;
  last_active: string | null;
}

export interface ProjectSummary {
  id: string;
  slug: string;
  title: string;
  tool_id: string;
  /** The folder on the device asked for; without one, on the device it was most recently worked on */
  source_path: string;
  visibility: string;
  document_count: number;
  created_at: string;
  updated_at: string | null;
  /** Where the project lives, most recently active first */
  devices?: ProjectDevice[];
}

/** A conversation's saved settings: what the page restores when it's opened again. */
export interface ConversationConfig {
  execution_mode?: string;
  executionMode?: string;
  model?: string;
  selectedModel?: string;
  effort?: string;
  cwd?: string;
  device_id?: string;
  project_id?: string;
  project_title?: string;
  session_id?: string;
  source_device_id?: string;
  permission_mode?: string;
  origin_session_id?: string;
  pinned?: boolean;
  compact_mode?: boolean;
  worktree?: boolean;
  [field: string]: unknown;
}

export interface AskConversationSummary {
  id: string;
  title: string;
  created_at: string | null;
  updated_at: string | null;
  device_id: string | null;
  device_name?: string | null;
  project_id?: string | null;
  project_title?: string | null;
  cwd?: string | null;
  config?: ConversationConfig;
  message_count: number;
  /** Older list rows carried these at the top level, not in config */
  execution_mode?: string;
  executionMode?: string;
  model?: string;
}

export interface PullRequestChecks {
  state: "success" | "failure" | "pending" | "none";
  passed: number;
  failed: number;
  pending: number;
  total: number;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  updatedAt: string;
  url: string;
  reviewDecision?: string;
  additions?: number;
  deletions?: number;
  checks: PullRequestChecks;
}

export interface PullRequestDetail extends PullRequestSummary {
  body: string;
  state: string;
  mergeable?: string;
  mergeStateStatus?: string;
  check_runs: { name: string; status: string; conclusion: string; url: string }[];
  files?: { path: string; additions: number; deletions: number }[];
  comments?: { author?: { login?: string }; body: string; createdAt?: string }[];
  review_comments?: { author: string; path: string; line: number | null; body: string; url: string; created_at: string }[];
  commits?: { messageHeadline?: string; oid?: string }[];
  diff: string;
  diff_truncated: boolean;
}

export interface AskConversationDetail {
  id: string;
  title: string;
  turns: Array<{
    index?: number;
    role: "user" | "assistant";
    content: string;
    images?: string[];
    thinking?: string;
    sources?: import("@/lib/ask/turns").Source[];
    toolCalls?: import("@/components/ExecutionCard").ToolCallItem[];
    created_at?: string;
    started_at?: string;
    duration_ms?: number;
  }>;
  total_turns?: number;
  has_more?: boolean;
  offset?: number;
  device_id: string | null;
  cwd: string | null;
  execution_mode?: string;
  model?: string;
  effort?: string;
  /** full | auto_edits | supervised | auto (lib/ask/permission-mode) */
  permission_mode?: string;
  project_id?: string;
  project_title?: string;
  session_id?: string;
  worktree?: boolean;
  source_device_id?: string;
  compact_mode?: boolean;
  ai_context?: {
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
  config?: ConversationConfig;
  active_run?: (AskRunSummary & { images?: string[] }) | null;
  created_at: string | null;
  updated_at: string | null;
  _etag?: string;
}

export interface AskRunSummary {
  conversation_id: string;
  title: string;
  question: string;
  execution_mode?: string | null;
  model?: string | null;
  device_name?: string | null;
  started_at: number;
  finished_at?: number | null;
  elapsed_seconds: number;
  done: boolean;
  cancelled: boolean;
  failed: boolean;
  current_step?: string;
  step_type?: "init" | "thinking" | "tool_call" | "executing" | "background" | "tool_result" | "generating" | "done" | "cancelled" | "error";
  tool_name?: string | null;
  step_count?: number;
  events: number;
}

export interface ProactiveSettings {
  enabled: boolean;
  morning_brief_enabled: boolean;
  morning_brief_time: string;
  evening_reflection_enabled: boolean;
  evening_reflection_time: string;
  device_alert_enabled: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  timezone_offset_hours: number;
  auto_approve_safe: boolean;
}

export interface AgentMissionItem {
  id: string;
  title: string;
  goal: string;
  status: "queued" | "running" | "waiting_approval" | "paused" | "succeeded" | "failed" | "cancelled";
  risk_level: string;
  current_step: number;
  steps_count?: number;
  steps?: unknown[];
  pending_action?: { action?: string; prompt?: string; command?: string } | null;
  summary?: string;
  error?: string;
  last_heartbeat?: string;
  created_at?: string;
}

export interface DailyLifeRhythm {
  id: string;
  date: string;
  wakeup_time: string | null;
  bedtime: string | null;
  sleep_hours: number | null;
  total_screen_minutes: number;
  productive_minutes: number;
  distraction_minutes: number;
  app_usages: Array<{
    name: string;
    category: "work" | "social" | "entertainment" | "reading" | "general";
    minutes: number;
    icon?: string;
  }>;
  ai_advice: string | null;
}

export interface LLMPreset {
  id: string;
  name: string;
  icon: string;
  base_url: string;
  models: string[];
  default_model: string;
  default_background_model: string;
  help_url: string;
}

export interface LLMSettingsData {
  custom_enabled: boolean;
  provider: string;
  base_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  primary_model: string;
  background_model: string;
  fallback_model: string;
  temperature: number;
  max_tokens: number;
}

export interface LLMProfileResponse {
  settings: LLMSettingsData;
  system_default: {
    base_url: string;
    model: string;
    provider: string;
  };
  presets: LLMPreset[];
}

export interface LLMUpdateRequest {
  custom_enabled?: boolean;
  provider?: string;
  base_url?: string;
  api_key?: string;
  primary_model?: string;
  background_model?: string;
  fallback_model?: string;
  temperature?: number;
  max_tokens?: number;
}

export interface LLMTestRequest {
  provider?: string;
  base_url?: string;
  api_key?: string;
  primary_model?: string;
}

export interface LLMTestResponse {
  success: boolean;
  latency_ms: number;
  reply?: string;
  error?: string;
  provider?: string;
  model?: string;
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  old_line: number | null;
  new_line: number | null;
  content: string;
}

export interface GitDiffHunk {
  header: string;
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: GitDiffLine[];
}

export interface GitDiffFile {
  path: string;
  old_path?: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated?: boolean;
  hunks: GitDiffHunk[];
}

export interface GitCheckpointSummary {
  id: string;
  before_ref: string;
  after_ref: string;
  created_at?: string;
}

export interface GitCommitSummary {
  sha: string;
  parent_sha: string;
  short_sha: string;
  subject: string;
  created_at?: string | null;
}

export interface GitDiffResponse {
  ok: boolean;
  error?: string;
  repo_root?: string;
  branch?: string;
  head_sha?: string;
  is_dirty?: boolean;
  base_ref?: string;
  target_ref?: string;
  total_files?: number;
  total_additions?: number;
  total_deletions?: number;
  truncated?: boolean;
  files?: GitDiffFile[];
  checkpoints?: GitCheckpointSummary[];
  recent_commits?: GitCommitSummary[];
  legacy_fallback?: boolean;
  client_version?: string | null;
}

export interface GitRestoreResponse {
  ok: boolean;
  error?: string;
  repo_root?: string;
  branch?: string;
  restored_ref?: string;
  backup_ref?: string;
  files_restored?: number;
  files_removed?: number;
}

export interface GitDeliverResponse {
  ok: boolean;
  error?: string;
  repo_root?: string;
  branch?: string;
  commit_sha?: string;
  pushed?: boolean;
  push_output?: string;
  pr_url?: string;
  pr_error?: string;
  summary?: string;
}

export interface ConversationHandoffOrigin {
  conversation_id: string;
  title?: string;
  execution_mode?: string;
  session_id?: string;
  handed_off_at?: string;
  checkpoint?: {
    id?: string;
    repo_root?: string;
    branch?: string;
    before_ref?: string;
    after_ref?: string;
    files_changed?: number;
    insertions?: number;
    deletions?: number;
  };
}

export interface ConversationHandoffResponse {
  conversation: AskConversationDetail;
  handoff_prompt: string;
  latest_checkpoint?: ConversationHandoffOrigin["checkpoint"] | null;
}
