// Response and request shapes of the server API (split out of api-client.ts, which re-exports them).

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
  message_count?: number;
  tools?: string[];
  tokens_total?: number;
  tokens_input?: number;
  tokens_cache_read?: number;
  tokens_cache_write?: number;
  tokens_output?: number;
  token_calls?: number;
}

export interface DailyToolTokenSummary {
  total_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  calls: number;
}

export interface DailyTokenUsage {
  total_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  calls: number;
  by_tool: Record<string, DailyToolTokenSummary>;
  by_model: Array<{ model: string; tool_id: string; total_tokens: number; calls: number }>;
}

export interface DailyDetail {
  date: string;
  total_documents: number;
  total_messages?: number;
  token_usage?: DailyTokenUsage;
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
export interface TimelinePreviewMessage {
  role: string;
  content: string;
  tool_name?: string;
  timestamp: string | null;
}

export interface TimelineArtifact {
  id: string;
  title: string;
  doc_type: string;
  content_preview: string | null;
  file_size_bytes: number;
}

export interface TimelineConversation {
  id: string;
  title: string;
  message_count: number;
  preview_messages: TimelinePreviewMessage[];
  file_size_bytes: number;
}

export interface TimelineEvent {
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
  refresh_token?: string;
  token_type: string;
  expires_in?: number;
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

export interface PublicStats {
  total_documents: number;
  total_messages: number;
  total_devices: number;
  total_tools: number;
}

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
  history: { version: number; published_at: string | null; auto_published?: boolean; rolled_back_from?: number | null }[];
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

export type Json = Record<string, unknown>;

/** A GET that skips the short-lived cache (status pages the user refreshes). */
export interface GuardOverview {
  enabled: boolean;
  tools: string[];
  server_tools?: string[];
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

import type { ChatAttachment } from "@/lib/ask/turns";

/** GET /api/ask/conversations/{id}/run: `ok` false when the server couldn't be asked (no network yet,
 * its trouble), `run` null when it holds none (404). */
export interface AskRunStatus {
  ok: boolean;
  run: (AskRunSummary & { images?: string[]; attachments?: ChatAttachment[] }) | null;
}

export interface QuotaModelItem {
  label: string;
  model_id: string;
  remaining_fraction?: number | null;
  remaining_percent?: number | null;
  status_text?: string;
  reset_time?: string;
}

export interface ToolQuotaInfo {
  tool: "antigravity" | "claude_code" | "codex" | "workbuddy" | "gemini";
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
    gemini?: ToolQuotaInfo;
  };
}

export interface AgentModelOption {
  reasoning_efforts?: string[];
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
  active_run?: (AskRunSummary & { images?: string[]; attachments?: ChatAttachment[] }) | null;
  created_at: string | null;
  updated_at: string | null;
  _etag?: string;
}

export interface AskRunSummary {
  conversation_id: string;
  title: string;
  question: string;
  attachments?: ChatAttachment[];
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
  auto_accept_corrections?: boolean;
  auto_publish_skills?: boolean;
  auto_publish_skills_min_seen?: number;
  auto_publish_profile?: boolean;
  auto_tune_retrieval?: boolean;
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

export interface AgentBridgeConfigData {
  enabled: boolean;
  min_quota_percent: number;
  preferred_agents: string[];
  device_id?: string | null;
}

export interface AgentBridgeCandidate {
  device_id: string;
  device_name: string;
  agent: string;
  agent_label: string;
  model: string;
  remaining_percent: number | null;
  usable: boolean;
  quota_guarded: boolean;
  reason?: string;
}

export interface AgentBridgeStatus {
  enabled: boolean;
  min_quota_percent: number;
  preferred_agents: string[];
  device_id: string | null;
  online_devices: number;
  active_target: AgentBridgeCandidate | null;
  candidates: AgentBridgeCandidate[];
}

export interface AgentBridgeTestResponse {
  ok?: boolean;
  success: boolean;
  latency_ms: number;
  agent?: string;
  model?: string;
  device_name?: string;
  reply?: string;
  error?: string;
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
  agent_bridge?: AgentBridgeConfigData;
}

export interface LLMProfileResponse {
  settings: LLMSettingsData;
  agent_bridge_status?: AgentBridgeStatus;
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
  agent_bridge?: Partial<AgentBridgeConfigData>;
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

export interface RerankPreset {
  id: string;
  name: string;
  api_url: string;
  models: string[];
  default_model: string;
  no_key_required?: boolean;
  help_url?: string;
}

export interface EmbeddingPreset {
  id: string;
  name: string;
  api_mode: "openai" | "local";
  api_url: string;
  models: string[];
  default_model: string;
  no_key_required?: boolean;
  help_url?: string;
}

export interface RerankSettingsData {
  enabled: boolean;
  provider: string;
  api_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  model: string;
  timeout_ms: number;
  candidates: number;
}

export interface EmbeddingSettingsData {
  enabled: boolean;
  provider: string;
  api_mode: "openai" | "local";
  api_url: string;
  api_key_masked: string;
  has_api_key: boolean;
  model: string;
}

export interface RetrievalSettingsResponse {
  status: string;
  message?: string;
  rerank: RerankSettingsData;
  embedding: EmbeddingSettingsData;
  system_default: {
    rerank_enabled: boolean;
    rerank_model: string;
    rerank_configured: boolean;
    embedding_configured: boolean;
    embedding_provider: string;
    embedding_model: string;
    embedding_dim: number;
    standalone_mode: boolean;
  };
  rerank_presets: RerankPreset[];
  embedding_presets: EmbeddingPreset[];
}

export interface RetrievalUpdateRequest {
  rerank?: {
    enabled: boolean;
    provider: string;
    api_url: string;
    api_key?: string;
    model: string;
    timeout_ms: number;
    candidates: number;
  };
  embedding?: {
    enabled: boolean;
    provider: string;
    api_mode: "openai" | "local";
    api_url: string;
    api_key?: string;
    model: string;
  };
}

export interface RerankTestResponse {
  ok?: boolean;
  success: boolean;
  latency_ms: number;
  model?: string;
  endpoint?: string;
  order_correct?: boolean;
  top_score?: number | null;
  bottom_score?: number | null;
  error?: string;
}

export interface EmbeddingTestResponse {
  ok?: boolean;
  success: boolean;
  latency_ms: number;
  model?: string;
  dim?: number;
  expected_dim?: number;
  error?: string;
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

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  has_git?: boolean;
}

export interface RemoteDirectoryRoot {
  label: string;
  path: string;
}

export interface RemoteDirectoryListResponse {
  ok: boolean;
  path: string;
  parent: string | null;
  platform: string;
  sep: string;
  home: string;
  roots: RemoteDirectoryRoot[];
  entries: RemoteDirectoryEntry[];
  truncated?: boolean;
  error?: string;
}

export interface RemoteDirectoryCreateResponse {
  ok: boolean;
  path: string;
  name: string;
  parent: string;
  created: boolean;
  error?: string;
}

export type McpTokenScope = "mcp:memory" | "mcp:full";

export interface McpTokenResponse {
  access_token: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  expires_at?: string | null;
  mcp_url?: string;
  token?: string;
}

export interface McpClientActivity {
  client_name: string;
  scope: McpTokenScope;
  auth_method: "oauth" | "personal_token" | "session_jwt" | "collector_token";
  last_used_at: string;
  ip_hint?: string;
}

export interface McpStatusResponse {
  mcp_url: string;
  mcp_token_version: number;
  revoked_at: string | null;
  recent_activity: McpClientActivity[];
}

export interface McpRevokeResponse {
  ok: true;
  mcp_token_version: number;
  revoked_at: string;
}

export interface ChatImportPreviewResponse {
  ok: true;
  detected_source: string;
  tool_id: string;
  total_conversations: number;
  total_messages: number;
  skipped_attachments: number;
  sample_titles: string[];
  warnings: string[];
}

export interface GeminiCliKeyStatusResponse {
  configured: boolean;
  masked_key: string;
  updated_at: string | null;
}

export interface ChatImportResponse {
  ok?: boolean;
  source?: string;
  detected_source?: string;
  tool_id?: string;
  machine_id?: string;
  imported?: number;
  imported_conversations?: number;
  conversations_imported?: number;
  created?: number;
  documents_created?: number;
  updated?: number;
  updated_conversations?: number;
  conversations_updated?: number;
  documents_updated?: number;
  skipped?: number;
  skipped_duplicates?: number;
  conversations_skipped?: number;
  documents_skipped?: number;
  messages?: number;
  imported_messages?: number;
  messages_imported?: number;
  total_messages?: number;
  counts?: Record<string, number>;
  warnings?: string[];
}
