// Settings from the environment, the same MEMENTO_* variables and defaults as server/server/config.py
// (both servers run side by side during the migration and must agree on secrets, URLs and policies).

import { createHmac } from "node:crypto";

import type { RemoteDesktopIceServer } from "@memento/core";

import { logServerDiagIfUnexpected } from "./diag-log";

type Env = Record<string, string | undefined>;

/** pydantic's bool parsing: 1/0, true/false, yes/no, on/off, t/f, y/n, any case. */
export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on", "t", "y"].includes(v)) return true;
  if (["0", "false", "no", "off", "f", "n"].includes(v)) return false;
  throw new Error(`not a boolean: ${raw}`);
}

function parseIntStrict(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n)) throw new Error(`MEMENTO_${name} must be an integer, got ${raw}`);
  return n;
}

function parseIntClamped(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractOriginsFromCsv(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol === "http:" || u.protocol === "https:") out.push(u.origin);
    } catch (err) {
      logServerDiagIfUnexpected("config.extractOriginsFromCsv", err, { entry: trimmed });
    }
  }
  return out;
}

/**
 * Builds a safe default CORS origin regex allowing:
 * - local dev / desktop standalone (`localhost`, `127.0.0.1`, `[::1]`, any port)
 * - Capacitor / Ionic mobile WebViews and Electron `file://`
 * - explicitly configured public / relay / LAN origins
 * Same-origin requests are additionally accepted dynamically in `app.ts`.
 */
export function buildDefaultCorsOriginRegex(opts: {
  publicUrl?: string;
  relayPublicOrigin?: string;
  lanUrls?: string;
}): string {
  const patterns: string[] = [
    "https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?",
    "(?:capacitor|ionic)://[^/]+",
    "file://.*",
  ];
  const configured = new Set<string>([
    ...extractOriginsFromCsv(opts.publicUrl ?? ""),
    ...extractOriginsFromCsv(opts.relayPublicOrigin ?? ""),
    ...extractOriginsFromCsv(opts.lanUrls ?? ""),
  ]);
  for (const origin of configured) {
    patterns.push(escapeRegexLiteral(origin));
  }
  return patterns.join("|");
}

/** SQLAlchemy's URL (postgresql+asyncpg://) as a plain postgres:// URL. */
export function plainDatabaseUrl(url: string): string {
  return url.replace(/^postgres(?:ql)?\+[a-z0-9]+:\/\//i, "postgres://").replace(/^postgresql:\/\//i, "postgres://");
}

export function loadSettings(env: Env = process.env) {
  const s = (name: string, fallback = "") => env[`MEMENTO_${name.toUpperCase()}`] ?? fallback;
  const rawRedisUrl = s("redis_url", "redis://localhost:6380/0").trim();
  const redisUrl = /^(none|off|disabled|local|memory)$/i.test(rawRedisUrl) ? "" : rawRedisUrl;
  const storageDir = s("storage_dir");
  const webUpstream = s("web_upstream").replace(/\/+$/, "");
  const publicUrl = s("public_url").trim();
  const relayPublicOrigin = s("relay_public_origin").trim().replace(/\/+$/, "");
  const lanUrls = s("lan_urls");
  const corsAllowOriginRegex =
    s("cors_allow_origin_regex").trim() ||
    buildDefaultCorsOriginRegex({ publicUrl, relayPublicOrigin, lanUrls });
  const isEmbeddedStandalone = !redisUrl && Boolean(storageDir || webUpstream);
  const rawEmbeddingServerUrl = env.MEMENTO_EMBEDDING_SERVER_URL?.trim();
  const embeddingServerUrl =
    rawEmbeddingServerUrl !== undefined
      ? /^(none|off|disabled)$/i.test(rawEmbeddingServerUrl)
        ? ""
        : rawEmbeddingServerUrl.replace(/\/+$/, "")
      : isEmbeddedStandalone
        ? ""
        : "http://host.docker.internal:8002";
  const settings = {
    databaseUrl: plainDatabaseUrl(s("database_url", "postgresql+asyncpg://postgres:postgres@localhost:5433/memento")),
    // "none"/"local"/"off"/"disabled"/"memory" explicitly disable external Redis (Electron utilityProcess drops empty-string env vars)
    redisUrl,
    shutdownDrainSeconds: parseIntStrict(s("shutdown_drain_seconds"), 600, "SHUTDOWN_DRAIN_SECONDS"),
    // S3 / MinIO and optional local-folder backend for single-installer desktop mode
    s3Endpoint: s("s3_endpoint", "http://localhost:9000"),
    s3AccessKey: s("s3_access_key", "minioadmin"),
    s3SecretKey: s("s3_secret_key", "minioadmin"),
    s3Bucket: s("s3_bucket", "memento"),
    storageDir,
    /** Maximum single chat attachment upload size in MiB (default 500 MiB, configurable without rebuild). */
    maxAttachmentMb: Math.max(1, Math.min(2048, parseIntStrict(s("max_attachment_mb"), 500, "MAX_ATTACHMENT_MB"))),
    // Auth
    secretKey: s("secret_key", "change-me-in-production"),
    algorithm: s("algorithm", "HS256"),
    accessTokenExpireMinutes: parseIntStrict(s("access_token_expire_minutes"), 60 * 24 * 7, "ACCESS_TOKEN_EXPIRE_MINUTES"),
    refreshTokenExpireMinutes: Math.max(
      60,
      parseIntStrict(s("refresh_token_expire_minutes"), 60 * 24 * 365, "REFRESH_TOKEN_EXPIRE_MINUTES"),
    ),
    mediaTicketTtlSeconds: Math.max(
      60,
      Math.min(3600, parseIntStrict(s("media_ticket_ttl_seconds"), 900, "MEDIA_TICKET_TTL_SECONDS")),
    ),
    allowLegacyQueryJwt: parseBool(s("allow_legacy_query_jwt"), false),
    dataKey: s("data_key"),
    collectorToken: s("collector_token", "collector-dev-token"),
    // Server
    host: s("host", "0.0.0.0"),
    port: parseIntStrict(s("port"), 8000, "PORT"),
    debug: parseBool(s("debug"), false),
    registrationMode: s("registration_mode", "open"),
    /** own: admins see only their own data; all (default): everyone's (enterprise_policy.sees_all) */
    adminScope: s("admin_scope", "all"),
    allowedModelHosts: s("allowed_model_hosts"),
    passwordLogin: parseBool(s("password_login"), true),
    auditRetentionDays: parseIntStrict(s("audit_retention_days"), 365, "AUDIT_RETENTION_DAYS"),
    /** Master switch for daily-table-retention cron (default true, but user data tables default to 0 = keep forever). */
    tableRetentionEnabled: parseBool(s("table_retention_enabled"), true),
    /** Days before trimming terminal device_tasks outputs/events (default 0 = keep forever; never trim user task assets by default). */
    taskRetentionDays: parseIntClamped(s("task_retention_days"), 0, 0),
    /** Days before pruning old document_versions sync-hash logs (default 0 = keep forever; never delete by default). */
    docVersionsRetentionDays: parseIntClamped(s("doc_versions_retention_days"), 0, 0),
    /** Minimum recent document_versions rows kept per document when docVersionsRetentionDays > 0. */
    docVersionsKeepPerDoc: parseIntClamped(s("doc_versions_keep_per_doc"), 20, 1),
    /** Days to keep operational metrics_snapshots telemetry (default 30; 0 = keep forever). */
    metricsRetentionDays: parseIntClamped(s("metrics_retention_days"), 30, 0),
    remoteExec: (env.MEMENTO_REMOTE_EXEC ?? "").trim() === "1",
    remoteExecPolicy: s("remote_exec_policy", "off"),
    // OAuth / SSO / SCIM
    githubClientId: s("github_client_id"),
    githubClientSecret: s("github_client_secret"),
    wechatToken: s("wechat_token"),
    wechatTokenPrevious: s("wechat_token_previous"),
    oidcIssuer: s("oidc_issuer"),
    oidcClientId: s("oidc_client_id"),
    oidcClientSecret: s("oidc_client_secret"),
    oidcDisplayName: s("oidc_display_name", "企业账号"),
    oidcScopes: s("oidc_scopes", "openid email profile"),
    oidcAllowedDomains: s("oidc_allowed_domains"),
    oidcAutoCreate: parseBool(s("oidc_auto_create"), true),
    oidcAdminGroup: s("oidc_admin_group"),
    scimToken: s("scim_token"),
    publicUrl,
    /** Optional Next.js standalone upstream URL (e.g. http://127.0.0.1:38770) for single-port standalone mode */
    webUpstream,
    /** Starlette matches the whole origin against it (re.fullmatch); defaults to safe local/mobile/configured origins */
    corsAllowOriginRegex,
    /** Trust X-Forwarded-For / X-Real-IP / CF-Connecting-IP even from non-private peer sockets (default false: only private/loopback proxies trusted) */
    trustProxy: parseBool(s("trust_proxy"), false),
    /** Optional Ed25519 PEM private key used to sign OTA project_blueprint.mjs downloads */
    blueprintSigningKey: s("blueprint_signing_key").trim(),
    /** Optional bearer token for Prometheus scraping at GET /api/metrics/prometheus */
    metricsToken: s("metrics_token").trim(),
    // Studio / Updates
    studioFilmkitUrl: s("studio_filmkit_url", "http://127.0.0.1:8765"),
    studioFilmkitToken: s("studio_filmkit_token"),
    studioLocalVideoDir: s("studio_local_video_dir", "/data2/memento/studio_videos"),
    updatesDir: s("updates_dir"),
    githubRepo: s("github_repo", "ddong8/memento"),
    updateCacheTtl: parseIntStrict(s("update_cache_ttl"), 300, "UPDATE_CACHE_TTL"),
    githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || "",
    // LAN / WebRTC / APNs
    lanUrls,
    stunUrls: s("stun_urls", "stun:stun.miwifi.com:3478,stun:stun.chat.bilibili.com:3478,stun:stun.cloudflare.com:3478"),
    turnUrls: s("turn_urls", "").trim(),
    turnSecret: s("turn_secret", "").trim(),
    turnUsername: s("turn_username", "").trim(),
    turnCredential: s("turn_credential", "").trim(),
    turnTtlSec: Math.max(300, Math.min(86_400, parseIntStrict(s("turn_ttl_sec"), 3600, "TURN_TTL_SEC"))),
    cfTurnKeyId: s("cf_turn_key_id", "").trim(),
    cfTurnApiToken: s("cf_turn_api_token", "").trim(),
    apnsAuthKey: s("apns_auth_key"),
    apnsKeyId: s("apns_key_id", "JMF779PKS9"),
    apnsTeamId: s("apns_team_id", "WHNZV34GK4"),
    apnsBundleId: s("apns_bundle_id", "com.ihasy.memento"),
    apnsProduction: parseBool(s("apns_production"), true),
    // Embeddings (local BGE-M3 or OpenAI-compatible such as SiliconFlow)
    embeddingDim: parseIntStrict(s("embedding_dim"), 1024, "EMBEDDING_DIM"),
    embeddingProvider: s("embedding_provider", "local").trim().toLowerCase(),
    embeddingServerUrl,
    embeddingApiUrl: s("embedding_api_url", "https://api.siliconflow.cn/v1").replace(/\/+$/, ""),
    embeddingApiKey: s("embedding_api_key"),
    embeddingAuthToken: s("embedding_auth_token").trim(),
    embeddingModel: s("embedding_model", "BAAI/bge-m3"),
    // Optional cross-encoder reranker (default OFF: candidate passages are sent to the configured endpoint)
    rerankEnabled: parseBool(s("rerank_enabled"), false),
    rerankApiUrl: s("rerank_api_url").trim().replace(/\/+$/, ""),
    rerankApiKey: s("rerank_api_key").trim(),
    rerankModel: s("rerank_model", "BAAI/bge-reranker-v2-m3").trim(),
    rerankTimeoutMs: Math.max(500, Math.min(30_000, parseIntStrict(s("rerank_timeout_ms"), 3000, "RERANK_TIMEOUT_MS"))),
    rerankCandidates: Math.max(5, Math.min(100, parseIntStrict(s("rerank_candidates"), 40, "RERANK_CANDIDATES"))),
    sessionHeavyTokens: parseIntStrict(s("session_heavy_tokens"), 150000, "SESSION_HEAVY_TOKENS"),
    messageAuditMode: s("message_audit_mode", "observe").trim().toLowerCase(),
    enableScheduler: parseBool(s("enable_scheduler"), false),
    // Database, media cache, import/export, delegation & runner limits (converged from scattered process.env reads)
    skipDdlMigrations: parseBool(s("skip_ddl_migrations"), false),
    dbPoolSize: parseIntClamped(s("db_pool_size"), 20, 4),
    dbStatementTimeoutMs: parseIntClamped(s("db_statement_timeout_ms"), 60_000, 0),
    dbIdleTxTimeoutMs: parseIntClamped(s("db_idle_tx_timeout_ms"), 60_000, 0),
    mediaCacheMaxBytes: parseIntClamped(s("media_cache_max_bytes"), 5 * 1024 * 1024 * 1024, 64 * 1024 * 1024),
    importMaxUploadBytes: parseIntClamped(s("import_max_upload_bytes"), 100 * 1024 * 1024, 1024 * 1024),
    importMaxEntryBytes: parseIntClamped(s("import_max_entry_bytes"), 512 * 1024 * 1024, 1024 * 1024),
    importMaxTotalBytes: parseIntClamped(s("import_max_total_bytes"), 2 * 1024 * 1024 * 1024, 1024 * 1024),
    exportMaxBytes: parseIntClamped(s("export_max_bytes"), 1024 * 1024 * 1024, 1024 * 1024),
    maxDelegationDepth: parseIntClamped(s("max_delegation_depth"), 2, 1),
    compactionAgeDays: parseIntClamped(s("compaction_age_days"), 7, 1),
    geoipDbPath: s("geoip_db", "/data/geoip/GeoLite2-City.mmdb"),
    // Default AI providers & health balance alert
    aiBaseUrl: s("ai_base_url", "https://coding.dashscope.aliyuncs.com/v1").trim().replace(/\/+$/, ""),
    aiApiKey: s("ai_api_key").trim(),
    aiModel: s("ai_model", "kimi-k2.5").trim(),
    aiBackgroundModel: s("ai_background_model").trim(),
    aiFallbackBaseUrl: s("ai_fallback_base_url", "https://oneapi.aiphacas.com/v1").trim().replace(/\/+$/, ""),
    aiFallbackApiKey: s("ai_fallback_api_key").trim(),
    aiFallbackModel: s("ai_fallback_model", "qwen3.8-27b").trim(),
    aiProvidersJson: s("ai_providers").trim(),
    aiBalanceAlert: parsePositiveNumber(s("ai_balance_alert"), 10),
    // Collaborative plan runner settings
    planMaxSteps: parseIntClamped(s("plan_max_steps"), 8, 1),
    planMaxAttempts: parseIntClamped(s("plan_max_attempts"), 3, 1),
    planParallel: parseIntClamped(s("plan_parallel"), 4, 1),
    planStepTimeout: parseIntClamped(s("plan_step_timeout"), 1800, 60),
    planMinQuota: parseIntClamped(s("plan_min_quota"), 10, 0),
    planQuotaMaxAge: parseIntClamped(s("plan_quota_max_age"), 60, 5),
    // Blind HTTPS reverse tunnel hardening (/api/relay)
    relayPublicOrigin,
    relayMaxTunnels: parseIntClamped(s("relay_max_tunnels"), 200, 1),
    relayMaxPendingPerTunnel: parseIntClamped(s("relay_max_pending_per_tunnel"), 64, 1),
    relayConnectRateLimitPerMin: parseIntClamped(s("relay_connect_rate_limit_per_min"), 30, 1),
    /** The commit this build is from; /health reports it (the deploy job waits for it). */
    buildSha: env.MEMENTO_BUILD_SHA ?? "dev",
  };
  return settings;
}

export type Settings = ReturnType<typeof loadSettings>;

export type RemoteDesktopIceSettings = Pick<
  Settings,
  | "stunUrls"
  | "turnUrls"
  | "turnSecret"
  | "turnUsername"
  | "turnCredential"
  | "turnTtlSec"
  | "cfTurnKeyId"
  | "cfTurnApiToken"
>;

function splitCsvUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Builds WebRTC ICE server entries for Remote Desktop sessions.
 * When `turnUrls` + `turnSecret` are configured, mints short-lived coturn REST API
 * HMAC-SHA1 ephemeral credentials (`<expiry>:<userId>`) so static secrets never reach browsers.
 */
export function buildRemoteDesktopIceServers(
  settings: RemoteDesktopIceSettings,
  userId: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): { iceServers: RemoteDesktopIceServer[]; hasTurn: boolean } {
  const iceServers: RemoteDesktopIceServer[] = [];
  for (const url of splitCsvUrls(settings.stunUrls)) {
    iceServers.push({ urls: url });
  }

  const turnUrls = splitCsvUrls(settings.turnUrls);
  const turnSecret = (settings.turnSecret || "").trim();
  const turnUsername = (settings.turnUsername || "").trim();
  const turnCredential = (settings.turnCredential || "").trim();
  let hasTurn = false;

  if (turnUrls.length > 0 && turnSecret) {
    const effectiveNow = Number.isFinite(nowSec) ? nowSec : Date.now() / 1000;
    const ttl = Number.isFinite(settings.turnTtlSec)
      ? Math.max(300, Math.min(86_400, Math.floor(settings.turnTtlSec)))
      : 3600;
    const safeUser = (userId || "anon").replaceAll(":", "").slice(0, 24) || "anon";
    const username = `${Math.floor(effectiveNow + ttl)}:${safeUser}`;
    const credential = createHmac("sha1", turnSecret).update(username, "utf8").digest("base64");
    for (const url of turnUrls) {
      iceServers.push({ urls: url, username, credential });
    }
    hasTurn = true;
  } else if (turnUrls.length > 0 && turnUsername && turnCredential) {
    for (const url of turnUrls) {
      iceServers.push({ urls: url, username: turnUsername, credential: turnCredential });
    }
    hasTurn = true;
  }

  return { iceServers, hasTurn };
}

/** Refuse to start with the development defaults when debug is off (config.py validate_production). */
export function validateProduction(settings: Settings, env: Env = process.env): void {
  const bad: string[] = [];
  if (settings.secretKey === "change-me-in-production") bad.push("MEMENTO_SECRET_KEY");
  if (settings.collectorToken === "collector-dev-token") bad.push("MEMENTO_COLLECTOR_TOKEN");
  if (bad.length && !settings.debug) {
    throw new Error(`Insecure defaults detected in non-debug mode: ${bad.join(", ")}. Set these or export MEMENTO_DEBUG=1 for local dev.`);
  }
  void env;
}
