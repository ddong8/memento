import type { AgyModel } from "../agy-models.js";
import type { LimitedModel } from "../model-limits.js";

export type JsonRecord = Record<string, unknown>;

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
  /** Models out of quota while the others still answer (model-limits.ts): the model picker marks them. */
  limited_models?: LimitedModel[];
  /** The model the agent uses when none is asked for, as its last run named it. */
  default_model?: string;
  error?: string;
  details?: Record<string, unknown>;
}

export interface DeviceQuotasReport {
  device_id?: string;
  device_name?: string;
  timestamp: string;
  tools: {
    antigravity?: ToolQuotaInfo;
    claude_code?: ToolQuotaInfo;
    codex?: ToolQuotaInfo;
    workbuddy?: ToolQuotaInfo;
    gemini?: ToolQuotaInfo;
  };
}

export interface AgySummaryBucketRaw {
  window?: string;
  displayName?: string;
  remainingFraction?: number;
  resetTime?: string;
}

export interface AgySummaryGroupRaw {
  displayName?: string;
  description?: string;
  buckets?: AgySummaryBucketRaw[];
}

export interface AgyQuotaSummaryRaw {
  groups?: AgySummaryGroupRaw[];
}

export interface AgyRawModelConfig {
  disabled?: boolean;
  label?: string;
  modelId?: string;
  modelOrAlias?: { model?: string };
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

export interface AgyUserStatusRaw {
  name?: string;
  email?: string;
  userTier?: { name?: string };
  planStatus?: {
    planInfo?: { planName?: string; teamsTier?: string; monthlyPromptCredits?: number; monthlyFlowCredits?: number };
    availablePromptCredits?: number;
    availableFlowCredits?: number;
  };
  cascadeModelConfigData?: {
    clientModelConfigs?: AgyRawModelConfig[];
    defaultOverrideModelConfig?: { modelOrAlias?: { model?: string } };
  };
}

export interface AgyAvailableModelMeta {
  displayName?: string;
  isInternal?: boolean;
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

export interface AgyAvailableModelsRaw {
  models?: Record<string, AgyAvailableModelMeta>;
  tieredModelIds?: Record<string, string[]>;
  agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>;
  defaultAgentModelId?: string;
}

export interface AgyRetrieveQuotaRaw {
  buckets?: Array<{ modelId?: string; remainingFraction?: number; resetTime?: string }>;
}

export interface AgyLoadCodeAssistRaw {
  paidTier?: { id?: string; name?: string };
  currentTier?: { id?: string; name?: string };
}

export interface QuotaBucket {
  fraction: number;
  reset?: string;
  /** Which limit it is, for a model whose group shares several. */
  label?: string;
}

export interface AgyCliQuotaDeps {
  readAccessToken?: (home: string) => Promise<{ token: string; email?: string; models?: AgyModel[] } | undefined>;
  fetchCloudcode?: (method: string, token: string, body: unknown) => Promise<unknown>;
  readUsage?: (home: string, force?: boolean) => Promise<AgyQuotaSummaryRaw | undefined>;
  readModels?: (home: string, force?: boolean) => Promise<AgyModel[] | undefined>;
  runUsageCommand?: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
}

export interface ClaudeUsageWindowRaw {
  utilization?: number;
  resets_at?: string | null;
}

export interface ClaudeUsageLimitRaw {
  group?: string;
  kind?: string;
  severity?: string;
  resets_at?: string | null;
}

export interface ClaudeUsage extends JsonRecord {
  five_hour?: ClaudeUsageWindowRaw;
  seven_day?: ClaudeUsageWindowRaw;
  limits?: ClaudeUsageLimitRaw[];
  error?: string;
  statusCode?: number;
}

export interface ClaudeJsonFile {
  oauthAccount?: {
    accountUuid?: string;
    accountEmailAddress?: string;
    emailAddress?: string;
    displayName?: string;
    fullName?: string;
    organizationName?: string;
    organizationRateLimitTier?: string;
    organizationType?: string;
    billingType?: string;
  };
  cachedUsageUtilization?: { utilization?: ClaudeUsage };
  additionalModelOptionsCache?: Array<{ label?: string; value?: string; description?: unknown }>;
  userID?: string;
}

export interface ClaudeSettingsFile {
  env?: Record<string, string | undefined>;
  model?: string;
}

export interface CodexJwtClaims {
  email?: string;
  name?: string;
  "https://api.openai.com/auth"?: { chatgpt_plan_type?: string };
}

export interface CodexWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexLimit {
  limitId?: string;
  normalModelSlug?: string | null;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  rateLimitReachedType?: string | null;
}

/** What `account/rateLimits/read` answers (codex app-server, checked on codex-cli 0.163). */
export interface CodexRateLimits {
  ordinaryUsageAllowed?: boolean;
  rateLimits?: CodexLimit | null;
  rateLimitsByLimitId?: Record<string, CodexLimit> | null;
}
