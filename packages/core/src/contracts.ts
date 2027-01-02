/**
 * Shared compile-time DTOs, constants, type guards, and pure validation helpers
 * used across Memento's server, daemon, web, desktop, and mobile packages.
 *
 * Strictly zero runtime external/Node dependencies so it works identically in
 * Node.js, browsers, Electron, and React Native.
 */
import type { AskStreamEvent } from "./events.js";

export type { AskStreamEvent } from "./events.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ============================================================================
// 1. Auth & Role Contracts
// ============================================================================

/** Canonical RBAC user roles recognized across server and clients. */
export const USER_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Extended role set including unapproved onboarding accounts (`pending`). */
export type AccountRole = UserRole | "pending";

/** Account lifecycle status. */
export type UserStatus = "active" | "pending" | "disabled" | (string & {});

/** Privilege rank for `UserRole` (higher = more privileged). */
export const USER_ROLE_RANK: Readonly<Record<UserRole, number>> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

/**
 * JWT authorization scope.
 * - `full`: Interactive login session with full role permissions.
 * - `collector_exchange`: Token exchanged from a device `collector_token`; barred from `/api/admin/**`
 *   and privileged account mutations.
 * - `media_ticket`: Short-lived (5-15 min) scoped ticket valid ONLY for media/file/studio downloads & streaming.
 * - `stream_ticket`: Short-lived (5-15 min) scoped ticket valid ONLY for SSE event/media streams.
 * - `refresh`: Long-lived sliding refresh token valid ONLY at `/api/auth/refresh` (never accepted on general APIs).
 */
export const TOKEN_SCOPES = [
  "full",
  "collector_exchange",
  "media_ticket",
  "stream_ticket",
  "refresh",
] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

/** Scopes permitted for short-lived URL/Cookie media & SSE tickets. */
export const SCOPED_MEDIA_TOKEN_SCOPES = ["media_ticket", "stream_ticket"] as const;
export type ScopedMediaTokenScope = (typeof SCOPED_MEDIA_TOKEN_SCOPES)[number];

/** Response from `POST /api/auth/media-ticket`. */
export interface MediaTicketPayload {
  ticket: string;
  scope: ScopedMediaTokenScope;
  expires_in: number;
  expires_at: number;
}

/** Response from `POST /api/auth/refresh` (and login/register sliding-refresh extensions). */
export interface RefreshTokenPayload {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in?: number;
  user_id?: string;
  role?: UserRole | string;
}

/**
 * Shared summary of an authenticated user session across `/api/auth/login`,
 * `/api/auth/me`, `/api/auth/refresh`, `/api/auth/token-exchange`, and `/api/auth/pair/claim`.
 */
export interface AuthSessionSummary {
  user_id: string;
  email?: string;
  name?: string | null;
  role: UserRole;
  status?: UserStatus;
  scope: TokenScope;
  token_version?: number;
  avatar_url?: string | null;
  /** Present only for the authenticated user's own `/api/auth/me` profile; never exposed for other accounts. */
  collector_token?: string | null;
  /** Optional JWT expiration timestamp (Unix epoch seconds). */
  expires_at?: number | null;
}

/**
 * Payload returned by `GET /api/auth/wechat/ticket`.
 * Every 6-digit login code is bound to a high-entropy client `challenge`/`nonce`
 * required when polling `GET /api/auth/wechat/poll`.
 */
export interface WechatTicketPayload {
  /** 6-digit login code entered in WeChat. */
  ticket: string;
  /** High-entropy client-bound challenge token (base64url). */
  challenge: string;
  /** Compatibility alias of `challenge` returned alongside it. */
  nonce: string;
  /** Ticket time-to-live in seconds (typically 300). */
  expires_in: number;
}

export type WechatTicketPollStatus =
  | "pending"
  | "success"
  | "expired"
  | "not_found"
  | "registration_closed"
  | "account_disabled"
  | "sso_required";

export interface WechatTicketPollResponse {
  status: WechatTicketPollStatus;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  user_id?: string;
  role?: UserRole | string;
  detail?: string;
}

const USER_ROLE_SET: ReadonlySet<string> = new Set(USER_ROLES);
const TOKEN_SCOPE_SET: ReadonlySet<string> = new Set(TOKEN_SCOPES);
const SCOPED_MEDIA_TOKEN_SCOPE_SET: ReadonlySet<string> = new Set(SCOPED_MEDIA_TOKEN_SCOPES);

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && USER_ROLE_SET.has(value);
}

export function isTokenScope(value: unknown): value is TokenScope {
  return typeof value === "string" && TOKEN_SCOPE_SET.has(value);
}

export function isScopedMediaTokenScope(value: unknown): value is ScopedMediaTokenScope {
  return typeof value === "string" && SCOPED_MEDIA_TOKEN_SCOPE_SET.has(value);
}

export function isMediaTicketPayload(value: unknown): value is MediaTicketPayload {
  if (!isPlainRecord(value)) return false;
  if (typeof value.ticket !== "string" || !value.ticket.trim()) return false;
  if (!isScopedMediaTokenScope(value.scope)) return false;
  if (typeof value.expires_in !== "number" || !Number.isFinite(value.expires_in) || value.expires_in <= 0) return false;
  if (typeof value.expires_at !== "number" || !Number.isFinite(value.expires_at) || value.expires_at <= 0) return false;
  return true;
}

export function hasRoleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return USER_ROLE_RANK[role] >= USER_ROLE_RANK[minimum];
}

export function isAdminRole(role: unknown): role is "owner" | "admin" {
  return role === "owner" || role === "admin";
}

/**
 * True only when the caller holds an admin/owner role AND a `full` interactive session scope
 * (never a `collector_exchange` token).
 */
export function canAccessAdminScope(role: unknown, scope: unknown): boolean {
  return isAdminRole(role) && scope === "full";
}

export function isAuthSessionSummary(value: unknown): value is AuthSessionSummary {
  if (!isPlainRecord(value)) return false;
  if (typeof value.user_id !== "string" || !value.user_id.trim()) return false;
  if (!isUserRole(value.role)) return false;
  if (!isTokenScope(value.scope)) return false;
  if (value.email !== undefined && typeof value.email !== "string") return false;
  if (value.name !== undefined && value.name !== null && typeof value.name !== "string") return false;
  if (value.status !== undefined && typeof value.status !== "string") return false;
  if (
    value.token_version !== undefined &&
    (typeof value.token_version !== "number" || !Number.isInteger(value.token_version) || value.token_version < 1)
  ) {
    return false;
  }
  if (value.avatar_url !== undefined && value.avatar_url !== null && typeof value.avatar_url !== "string") return false;
  if (value.collector_token !== undefined && value.collector_token !== null && typeof value.collector_token !== "string") {
    return false;
  }
  if (
    value.expires_at !== undefined &&
    value.expires_at !== null &&
    (typeof value.expires_at !== "number" || !Number.isFinite(value.expires_at))
  ) {
    return false;
  }
  return true;
}

export function isWechatTicketPayload(value: unknown): value is WechatTicketPayload {
  if (!isPlainRecord(value)) return false;
  if (typeof value.ticket !== "string" || !value.ticket.trim()) return false;
  if (typeof value.challenge !== "string" || !value.challenge.trim()) return false;
  if (typeof value.nonce !== "string" || !value.nonce.trim()) return false;
  if (typeof value.expires_in !== "number" || !Number.isFinite(value.expires_in) || value.expires_in <= 0) return false;
  return true;
}

// ============================================================================
// 2. Ask Stream SSE Event Contracts
// ============================================================================

/** Exhaustive list of canonical SSE event `type` discriminants emitted by `/api/ask` and `/api/ask/conversations/:id/stream`. */
export const ASK_STREAM_EVENT_TYPES = [
  "run_started",
  "conversation_id",
  "sources",
  "context_stats",
  "context_compacted",
  "tool_call",
  "task_progress",
  "task_chunk",
  "tool_stream",
  "task_alert",
  "alert",
  "task_event",
  "checkpoint",
  "tool_result",
  "thinking",
  "delta",
  "done",
  "cancelled",
  "error",
  "ping",
] as const;

/** Discriminant union of every `AskStreamEvent["type"]`. */
export type AskStreamEventType = AskStreamEvent["type"];

// Compile-time check: fails if `ASK_STREAM_EVENT_TYPES` drifts from `AskStreamEvent["type"]`.
type _AssertAskStreamEventTypesExact = [
  Exclude<AskStreamEventType, (typeof ASK_STREAM_EVENT_TYPES)[number]>,
  Exclude<(typeof ASK_STREAM_EVENT_TYPES)[number], AskStreamEventType>,
] extends [never, never]
  ? true
  : never;
const _ASK_STREAM_EVENT_TYPES_EXACT: _AssertAskStreamEventTypesExact = true;
void _ASK_STREAM_EVENT_TYPES_EXACT;

export const TERMINAL_ASK_STREAM_EVENT_TYPES = ["done", "cancelled", "error"] as const;
export type TerminalAskStreamEventType = (typeof TERMINAL_ASK_STREAM_EVENT_TYPES)[number];

const ASK_STREAM_EVENT_TYPE_SET: ReadonlySet<string> = new Set(ASK_STREAM_EVENT_TYPES);
const TERMINAL_ASK_STREAM_EVENT_TYPE_SET: ReadonlySet<string> = new Set(TERMINAL_ASK_STREAM_EVENT_TYPES);

export function isAskStreamEventType(value: unknown): value is AskStreamEventType {
  return typeof value === "string" && ASK_STREAM_EVENT_TYPE_SET.has(value);
}

/** Runtime type guard validating both the `type` discriminant and required payload fields of an `AskStreamEvent`. */
export function isAskStreamEvent(value: unknown): value is AskStreamEvent {
  if (!isPlainRecord(value) || !isAskStreamEventType(value.type)) return false;
  switch (value.type) {
    case "conversation_id":
      return typeof value.id === "string" && value.id.length > 0;
    case "sources":
      return Array.isArray(value.sources);
    case "tool_call":
      return typeof value.name === "string";
    case "task_chunk":
      return (value.stream === "stdout" || value.stream === "stderr") && typeof value.text === "string";
    case "tool_stream":
      return (
        typeof value.text === "string" &&
        (value.stream === undefined || value.stream === "stdout" || value.stream === "stderr")
      );
    case "task_alert":
      return isPlainRecord(value.alert);
    case "alert":
      return typeof value.message === "string";
    case "task_event":
      return isPlainRecord(value.event) && typeof value.event.kind === "string";
    case "tool_result":
      return isPlainRecord(value.result);
    case "thinking":
    case "delta":
      return typeof value.text === "string";
    case "error":
      return typeof value.message === "string";
    case "run_started":
    case "context_stats":
    case "context_compacted":
    case "task_progress":
    case "checkpoint":
    case "done":
    case "cancelled":
    case "ping":
      return true;
  }
}

export function isTerminalAskStreamEvent(
  event: Pick<AskStreamEvent, "type">,
): event is Extract<AskStreamEvent, { type: TerminalAskStreamEventType }> {
  return TERMINAL_ASK_STREAM_EVENT_TYPE_SET.has(event.type);
}

// ============================================================================
// 3. Device & Agent Capability Contracts
// ============================================================================

/** Canonical IDs of AI coding agents & assistants supported across server, daemon, and clients. */
export const AGENT_TOOL_IDS = [
  "claude_code",
  "codex",
  "antigravity",
  "workbuddy",
  "cursor",
  "gemini",
  "opencode",
  "kiro",
  "copilot",
  "windsurf",
  "cline",
  "openclaw",
  "hermes",
  "alma",
] as const;

export type AgentToolId = (typeof AGENT_TOOL_IDS)[number];

/** Subset of `AgentToolId` supporting real-time subscription quota reporting. */
export const QUOTA_AGENT_TOOL_IDS = ["antigravity", "claude_code", "codex", "workbuddy"] as const;
export type QuotaAgentToolId = (typeof QUOTA_AGENT_TOOL_IDS)[number];

const AGENT_TOOL_ID_SET: ReadonlySet<string> = new Set(AGENT_TOOL_IDS);
const AGENT_TOOL_ALIASES: Readonly<Record<string, AgentToolId>> = {
  claude: "claude_code",
  "claude-code": "claude_code",
  claude_code: "claude_code",
  codex: "codex",
  agy: "antigravity",
  antigravity: "antigravity",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  cursor: "cursor",
  gemini: "gemini",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  opencode: "opencode",
  kiro: "kiro",
  copilot: "copilot",
  "copilot-cli": "copilot",
  copilot_cli: "copilot",
  windsurf: "windsurf",
  cline: "cline",
  openclaw: "openclaw",
  hermes: "hermes",
  alma: "alma",
};

export function isAgentToolId(value: unknown): value is AgentToolId {
  return typeof value === "string" && AGENT_TOOL_ID_SET.has(value);
}

/** Normalize CLI/binary/display aliases (e.g. `claude` -> `claude_code`, `agy` -> `antigravity`) to a canonical `AgentToolId`. */
export function normalizeAgentToolId(raw: unknown): AgentToolId | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(AGENT_TOOL_ALIASES, key)) {
    return AGENT_TOOL_ALIASES[key] ?? null;
  }
  return null;
}

export type QuotaType = "percentage" | "dynamic_rate_limit" | "token_payg" | "unlimited" | "gateway";

export interface QuotaModelItemDto {
  label: string;
  model_id: string;
  remaining_fraction?: number | null;
  remaining_percent?: number | null;
  status_text?: string;
  reset_time?: string;
}

export interface LimitedModelDto {
  family: string;
  model: string;
  until: string;
  message: string;
  since?: string;
}

export interface ToolQuotaDetailsDto {
  five_hour_utilization?: number | null;
  five_hour_resets_at?: string | null;
  seven_day_utilization?: number | null;
  seven_day_resets_at?: string | null;
  severity?: string;
  gateway_online?: boolean;
  gateway_alive?: boolean;
  custom_gateway?: boolean | string;
  quota_groups?: Array<{
    name: string;
    buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }>;
  }>;
  available_prompt_credits?: number | null;
  monthly_prompt_credits?: number | null;
  available_flow_credits?: number | null;
  monthly_flow_credits?: number | null;
  [field: string]: unknown;
}

export interface ToolQuotaSnapshot {
  tool: QuotaAgentToolId;
  name: string;
  available: boolean;
  logged_in?: boolean;
  account_email?: string;
  account_name?: string;
  plan_name?: string;
  tier?: string;
  quota_type?: QuotaType;
  quota_desc?: string;
  probe_source?: string;
  remaining_percent?: number | null;
  reset_time?: string | null;
  models?: QuotaModelItemDto[];
  limited_models?: LimitedModelDto[];
  default_model?: string;
  error?: string;
  details?: ToolQuotaDetailsDto;
}

/**
 * Device quota report shared by daemon probe (`DeviceQuotasReport`),
 * server `/api/agent/quotas`, and web quota widgets (`AgentQuotasResponse`).
 */
export interface DeviceQuotaSnapshot {
  device_id?: string;
  device_name?: string;
  timestamp: string;
  updated_at?: string;
  is_fallback?: boolean;
  device_online?: boolean;
  stale?: boolean;
  stale_reason?: string;
  refreshed?: boolean;
  tools: Partial<Record<QuotaAgentToolId, ToolQuotaSnapshot>>;
}

/** Default threshold (15 min) after which a cached quota report is treated as stale. */
export const DEFAULT_QUOTA_STALE_MS = 15 * 60_000;

export function isQuotaSnapshotStale(
  snapshot: Pick<DeviceQuotaSnapshot, "timestamp" | "updated_at" | "device_online" | "stale">,
  nowMs: number = Date.now(),
  staleThresholdMs: number = DEFAULT_QUOTA_STALE_MS,
): boolean {
  if (snapshot.stale === true) return true;
  if (snapshot.device_online === false) return true;
  const rawTs = snapshot.updated_at || snapshot.timestamp;
  const tsMs = Date.parse(rawTs);
  if (!Number.isFinite(tsMs)) return true;
  return Math.max(0, nowMs - tsMs) > staleThresholdMs;
}

export interface DeviceCollectionLagDto {
  messages: number;
  p50: number;
  p99: number;
  max: number;
}

export interface DeviceMessageAuditDto {
  checked: number;
  ok: number;
  needs_repair: number;
  repaired: number;
  missing: number;
  duplicates: number;
}

/** Device summary returned by `GET /api/devices`. */
export interface DeviceSummaryDto {
  id: string;
  name: string;
  device_id: string;
  collector_version: string | null;
  last_heartbeat: string | null;
  online: boolean;
  created_at?: string | null;
  document_count: number;
  /** Tools discovered, reported, or synced on this device. */
  tools?: Array<AgentToolId | (string & {})>;
  is_archived?: boolean;
  archived_at?: string | null;
  direct_endpoints?: string[];
  blueprint?: Record<string, unknown> | null;
  agent_login?: boolean;
  /** ACP agents installed on this device (e.g. `opencode`, `gemini`, `cursor`, `kiro`, `copilot`). */
  acp_agents?: string[];
  mcp?: Record<string, unknown> | null;
  collect?: Record<string, unknown> | null;
  lag?: DeviceCollectionLagDto;
  audit?: DeviceMessageAuditDto;
}

/** Remote task execution mode enforced by IT / MDM managed policy. */
export const MANAGED_REMOTE_TASK_MODES = ["all", "agent", "none"] as const;
export type ManagedRemoteTaskMode = (typeof MANAGED_REMOTE_TASK_MODES)[number];

/**
 * Wire/file JSON schema of enterprise MDM `managed.json`:
 * - macOS: `/Library/Application Support/Memento/managed.json`
 * - Windows: `%ProgramData%\Memento\managed.json`
 * - Linux: `/etc/memento/managed.json`
 */
export interface ManagedPolicySchema {
  /** Locked Memento server origin (`http://` or `https://`). */
  server_url?: string;
  /** Remote execution policy: `all` (default), `agent` (no bare shell), or `none`. */
  remote_tasks?: ManagedRemoteTaskMode;
  /** Whitelisted directory roots accessible to remote tasks, file operations, and workspace sync. */
  allowed_roots?: string[];
}

/** Normalized runtime representation of a `ManagedPolicySchema`. */
export interface NormalizedManagedPolicy {
  serverUrl?: string;
  remoteTasks: ManagedRemoteTaskMode;
  allowedRoots: string[];
}

const MANAGED_REMOTE_TASK_MODE_SET: ReadonlySet<string> = new Set(MANAGED_REMOTE_TASK_MODES);
const HTTP_ORIGIN_RE = /^https?:\/\/[^/\s]+/i;

export function isManagedRemoteTaskMode(value: unknown): value is ManagedRemoteTaskMode {
  return typeof value === "string" && MANAGED_REMOTE_TASK_MODE_SET.has(value);
}

/** Strictly validates whether an unknown value conforms to `ManagedPolicySchema`. */
export function isManagedPolicySchema(value: unknown): value is ManagedPolicySchema {
  if (!isPlainRecord(value)) return false;
  if (value.server_url !== undefined) {
    if (typeof value.server_url !== "string" || !HTTP_ORIGIN_RE.test(value.server_url.trim())) {
      return false;
    }
  }
  if (value.remote_tasks !== undefined && !isManagedRemoteTaskMode(value.remote_tasks)) {
    return false;
  }
  if (value.allowed_roots !== undefined) {
    if (!Array.isArray(value.allowed_roots)) return false;
    for (const root of value.allowed_roots) {
      if (typeof root !== "string" || !root.trim() || root.includes("\0")) return false;
    }
  }
  return true;
}

/**
 * Fault-tolerant parser for `managed.json` payloads (object or JSON string):
 * malformed fields are ignored individually so a partial config error never locks the user out.
 */
export function parseManagedPolicySchema(raw: unknown): NormalizedManagedPolicy {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { remoteTasks: "all", allowedRoots: [] };
    }
  }
  if (!isPlainRecord(obj)) {
    return { remoteTasks: "all", allowedRoots: [] };
  }

  const rawUrl = typeof obj.server_url === "string" ? obj.server_url.trim().replace(/\/+$/, "") : "";
  const serverUrl = HTTP_ORIGIN_RE.test(rawUrl) ? rawUrl : undefined;
  const remoteTasks: ManagedRemoteTaskMode = isManagedRemoteTaskMode(obj.remote_tasks) ? obj.remote_tasks : "all";

  const allowedRoots: string[] = [];
  if (Array.isArray(obj.allowed_roots)) {
    const seen = new Set<string>();
    for (const item of obj.allowed_roots) {
      if (typeof item !== "string") continue;
      const cleaned = item.trim();
      if (!cleaned || cleaned.includes("\0") || seen.has(cleaned)) continue;
      seen.add(cleaned);
      allowedRoots.push(cleaned);
    }
  }

  return {
    ...(serverUrl ? { serverUrl } : {}),
    remoteTasks,
    allowedRoots,
  };
}

// ============================================================================
// 4. Pagination & API Error Contracts
// ============================================================================

export const DEFAULT_PAGINATION_LIMIT = 50;
export const DEFAULT_PAGINATION_MAX_LIMIT = 500;
export const DEFAULT_PAGINATION_MAX_OFFSET = 100_000;

/** Raw pagination query parameters accepted from HTTP query strings or RPC inputs. */
export interface PaginationParams {
  limit?: number | string | null;
  offset?: number | string | null;
}

/** Clamped, finite integer pagination values safe for SQL `LIMIT` / `OFFSET`. */
export interface ResolvedPagination {
  limit: number;
  offset: number;
}

export interface PaginationClampOptions {
  defaultLimit?: number;
  minLimit?: number;
  maxLimit?: number;
  defaultOffset?: number;
  maxOffset?: number;
}

/** Generic paginated list response envelope. */
export interface PaginatedResponse<T> {
  total: number;
  offset: number;
  limit: number;
  items: T[];
}

function parseFiniteInteger(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function clampInt(value: number, min: number, max: number): number {
  return normalizeZero(Math.min(max, Math.max(min, value)));
}

/**
 * Clamp arbitrary `limit` / `offset` inputs into safe finite integers within configured bounds.
 * Non-numeric, empty, `NaN`, or `±Infinity` values fall back to defaults instead of throwing or
 * amplifying queries to full-table scans.
 */
export function clampPagination(
  params?: PaginationParams | null,
  options?: PaginationClampOptions,
): ResolvedPagination {
  const minLimitRaw = options?.minLimit;
  const minLimit =
    typeof minLimitRaw === "number" && Number.isFinite(minLimitRaw) ? Math.max(0, Math.trunc(minLimitRaw)) : 1;

  const maxLimitRaw = options?.maxLimit;
  const maxLimit = Math.max(
    minLimit,
    typeof maxLimitRaw === "number" && Number.isFinite(maxLimitRaw)
      ? Math.trunc(maxLimitRaw)
      : DEFAULT_PAGINATION_MAX_LIMIT,
  );

  const defaultLimitRaw = options?.defaultLimit;
  const defaultLimit = clampInt(
    typeof defaultLimitRaw === "number" && Number.isFinite(defaultLimitRaw)
      ? Math.trunc(defaultLimitRaw)
      : DEFAULT_PAGINATION_LIMIT,
    minLimit,
    maxLimit,
  );

  const maxOffsetRaw = options?.maxOffset;
  const maxOffset =
    typeof maxOffsetRaw === "number" && Number.isFinite(maxOffsetRaw)
      ? Math.max(0, Math.trunc(maxOffsetRaw))
      : DEFAULT_PAGINATION_MAX_OFFSET;

  const defaultOffsetRaw = options?.defaultOffset;
  const defaultOffset = clampInt(
    typeof defaultOffsetRaw === "number" && Number.isFinite(defaultOffsetRaw) ? Math.trunc(defaultOffsetRaw) : 0,
    0,
    maxOffset,
  );

  const parsedLimit = parseFiniteInteger(params?.limit);
  const parsedOffset = parseFiniteInteger(params?.offset);

  return {
    limit: parsedLimit === null ? defaultLimit : clampInt(parsedLimit, minLimit, maxLimit),
    offset: parsedOffset === null ? defaultOffset : clampInt(parsedOffset, 0, maxOffset),
  };
}

/** FastAPI / Pydantic-compatible field validation error item (HTTP 422). */
export interface ApiValidationErrorItem {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input?: unknown;
  ctx?: Record<string, unknown>;
}

/**
 * Standard JSON error envelope returned by `@memento/server`.
 * - Business/auth errors: `{ detail: string }`
 * - Validation (422) errors: `{ detail: ApiValidationErrorItem[] }`
 * - Unexpected 5xx errors: `{ detail: "Internal Server Error", request_id: string }`
 */
export interface ApiErrorEnvelope {
  detail: string | ApiValidationErrorItem[];
  request_id?: string;
  code?: string;
  status?: number;
}

export function isApiValidationErrorItem(value: unknown): value is ApiValidationErrorItem {
  if (!isPlainRecord(value)) return false;
  if (typeof value.type !== "string" || typeof value.msg !== "string") return false;
  if (!Array.isArray(value.loc)) return false;
  return value.loc.every((segment) => typeof segment === "string" || typeof segment === "number");
}

export function isApiErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (!isPlainRecord(value)) return false;
  const validDetail =
    typeof value.detail === "string" ||
    (Array.isArray(value.detail) && value.detail.every((item) => isApiValidationErrorItem(item)));
  if (!validDetail) return false;
  if (value.request_id !== undefined && typeof value.request_id !== "string") return false;
  if (value.code !== undefined && typeof value.code !== "string") return false;
  if (value.status !== undefined && (typeof value.status !== "number" || !Number.isInteger(value.status))) return false;
  return true;
}

/** Extracts a concise human-readable error message from an `ApiErrorEnvelope`, string, or `Error`. */
export function extractApiErrorMessage(input: unknown, fallback = "Request failed"): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed || fallback;
  }
  if (input instanceof Error) {
    return input.message.trim() || fallback;
  }
  if (isApiErrorEnvelope(input)) {
    if (typeof input.detail === "string") {
      return input.detail.trim() || fallback;
    }
    const parts = input.detail
      .map((item) => {
        const path = item.loc.filter((s) => s !== "body" && s !== "query" && s !== "path").join(".");
        return path ? `${path}: ${item.msg}` : item.msg;
      })
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts.join("; ") : fallback;
  }
  return fallback;
}

/** Normalized external AI desktop/web client identifiers for chat archiving & export import. */
export const EXTERNAL_CHAT_SOURCES = [
  "claude_desktop",
  "claude_web",
  "gemini_app",
  "gemini",
  "chatgpt",
  "other",
] as const;
export type ExternalChatSource = (typeof EXTERNAL_CHAT_SOURCES)[number];

export interface ArchivedChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp?: string;
}

export interface ChatArchiveRequest {
  title: string;
  source?: ExternalChatSource | string;
  summary?: string;
  messages?: ArchivedChatMessage[];
  external_id?: string;
  project?: string;
  happened_at?: string;
}

export interface ChatArchiveResponse {
  ok: true;
  document_id: string;
  tool_id: string;
  relative_path: string;
  message_count: number;
  updated: boolean;
  memory_saved: boolean;
}

export interface ChatImportResponse {
  ok: true;
  detected_source: ExternalChatSource;
  tool_id: string;
  imported: number;
  updated: number;
  skipped: number;
  messages: number;
  warnings: string[];
}

export interface McpTokenResponse {
  access_token: string;
  token_type: "Bearer";
  scope: "mcp:memory" | "mcp:full";
  expires_in: number;
  expires_at: number;
  mcp_url: string;
}
