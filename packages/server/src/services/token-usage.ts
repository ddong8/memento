// Persistent idempotent token usage extraction, storage & background backfill across all AI tools.
// Extracts per-call token breakdowns during raw ingest BEFORE 10MB content capping or local retention pruning.
import { createHash } from "node:crypto";

import { and, asc, eq, gt, isNotNull, or, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { documents, machines, systemSettings, tokenUsageEvents } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { iterJsonObjects } from "./conversation-parser";

export interface ExtractedTokenEvent {
  sessionKey: string;
  callId: string;
  toolId: string;
  model: string;
  occurredAt: string; // ISO-8601 UTC
  inputTokens: number; // uncached prompt input
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ExtractTokenUsageParams {
  toolId: string;
  contentType: string;
  relativePath: string;
  content: string;
  sessionId?: string | null;
  fallbackTimestamp?: string | null;
  userId?: string | null;
}

const SKIP_TOKEN_TOOLS = new Set(["system", "memento"]);
const BACKFILL_CURSOR_KEY = "token_usage_backfill_v1";
const INSERT_BATCH_SIZE = 300;

/**
 * Detect Codex Desktop sessions imported from external agents (e.g. Claude Code).
 * These carry synthetic import timestamps and `external-import-turn-*` / `[external_agent_tool_*]` markers,
 * so they must be excluded from both daily activity counts and Codex token totals.
 */
export function isCodexExternalImportContent(toolId: string, content: string | null | undefined): boolean {
  if (toolId !== "codex" || !content) return false;
  return (
    content.includes('"external-import-turn-') ||
    content.includes("[external_agent_tool_call:") ||
    content.includes("[external_agent_tool_result]")
  );
}

function nonNegInt(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.trunc(val);
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  return 0;
}

function normalizeTimestampIso(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e11 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2020 && d.getUTCFullYear() <= 2100) {
      return d.toISOString();
    }
  } else if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (!Number.isNaN(ms)) {
      const d = new Date(ms);
      if (d.getUTCFullYear() >= 2020 && d.getUTCFullYear() <= 2100) {
        return d.toISOString();
      }
    }
  }
  return fallbackIso;
}

function stableHash(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 24);
}

export function deriveCanonicalSessionKey(
  toolId: string,
  relativePath: string,
  sessionId?: string | null,
  userId?: string | null,
): string {
  const normPath = (relativePath || "").replaceAll("\\", "/");
  const cleanSid = (sessionId || "").trim();
  const cleanUser = (userId || "").trim();
  const scopePrefix = cleanUser ? `u:${cleanUser}:` : "";
  // Keep subagent transcripts scoped distinctly from their parent session while remaining stable across machines.
  if (normPath.includes("/subagents/")) {
    const stem = normPath.split("/").pop()?.replace(/\.[^.]+$/, "") || stableHash(normPath);
    return `${scopePrefix}${toolId}:sub:${stem}`.slice(0, 255);
  }
  if (cleanSid && cleanSid !== "transcript") {
    return `${scopePrefix}${toolId}:${cleanSid}`.slice(0, 255);
  }
  if (normPath.includes("brain/")) {
    const m = /brain\/([0-9a-fA-F-]{8,})\//.exec(normPath);
    if (m) return `${scopePrefix}${toolId}:${m[1]!}`.slice(0, 255);
  }
  const stem = normPath.split("/").pop()?.replace(/\.[^.]+$/, "") || stableHash(normPath);
  return `${scopePrefix}${toolId}:${stem}`.slice(0, 255);
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function cleanModel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const m = raw.trim();
  if (!m || m === "<synthetic>") return "";
  return m.slice(0, 128);
}

function recordCandidate(map: Map<string, ExtractedTokenEvent>, ev: ExtractedTokenEvent): void {
  if (ev.totalTokens <= 0) return;
  const key = `${ev.sessionKey}\x00${ev.callId}`;
  const prev = map.get(key);
  if (!prev || ev.totalTokens > prev.totalTokens) {
    map.set(key, ev);
  } else if (prev && !prev.model && ev.model) {
    prev.model = ev.model;
  }
}

function extractFromClaudeObject(
  obj: Record<string, unknown>,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  if (obj.type !== "assistant") return;
  const msg = asObj(obj.message);
  if (!msg) return;
  const rawModel = typeof msg.model === "string" ? msg.model.trim() : "";
  if (rawModel === "<synthetic>") return;
  const usage = asObj(msg.usage);
  if (!usage) return;

  const inputTokens = nonNegInt(usage.input_tokens);
  const cacheReadTokens = nonNegInt(usage.cache_read_input_tokens);
  const cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(obj.timestamp, fallbackIso);
  const model = cleanModel(rawModel);
  const rawId =
    (typeof msg.id === "string" && msg.id.trim()) ||
    (typeof obj.requestId === "string" && obj.requestId.trim()) ||
    (typeof obj.uuid === "string" && obj.uuid.trim()) ||
    `h:${stableHash(`${occurredAt}|${model}|${inputTokens}|${cacheReadTokens}|${cacheWriteTokens}|${outputTokens}`)}`;

  recordCandidate(out, {
    sessionKey,
    callId: rawId.slice(0, 191),
    toolId: "claude_code",
    model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

function extractFromAntigravityObject(
  obj: Record<string, unknown>,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  if (obj.type !== "PLANNER_RESPONSE" && !("input_tokens" in obj) && !("output_tokens" in obj)) return;
  const inputTokens = nonNegInt(obj.input_tokens);
  const cacheReadTokens = nonNegInt(obj.cache_read_tokens ?? obj.cached_tokens);
  const cacheWriteTokens = nonNegInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens);
  const outputTokens = nonNegInt(obj.output_tokens);
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(obj.created_at ?? obj.timestamp, fallbackIso);
  const model = cleanModel(obj.model);
  const stepIdx = typeof obj.step_index === "number" && Number.isInteger(obj.step_index) ? `step:${obj.step_index}` : "";
  const callId = (
    stepIdx ||
    (typeof obj.id === "string" && obj.id.trim()) ||
    `h:${stableHash(`${occurredAt}|${model}|${inputTokens}|${cacheReadTokens}|${cacheWriteTokens}|${outputTokens}`)}`
  ).slice(0, 191);

  recordCandidate(out, {
    sessionKey,
    callId,
    toolId: "antigravity",
    model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

function extractFromCodexObject(
  obj: Record<string, unknown>,
  sessionKey: string,
  fallbackIso: string,
  state: { model: string },
  out: Map<string, ExtractedTokenEvent>,
): void {
  const msgType = typeof obj.type === "string" ? obj.type : "";
  const payload = asObj(obj.payload);

  if (msgType === "turn_context" && payload) {
    const m = cleanModel(payload.model);
    if (m) state.model = m;
    return;
  }
  if (msgType === "world_state" && payload) {
    const st = asObj(payload.state);
    const cm = asObj(st?.collaboration_mode);
    const m = cleanModel(cm?.model ?? st?.model);
    if (m) state.model = m;
    return;
  }
  if (msgType === "session_meta" && payload) {
    const m = cleanModel(payload.model);
    if (m) state.model = m;
    return;
  }
  if (msgType !== "event_msg" || !payload || payload.type !== "token_count") return;

  const info = asObj(payload.info);
  const last = asObj(info?.last_token_usage);
  if (!last) return;

  const rawInput = nonNegInt(last.input_tokens);
  const cacheReadTokens = nonNegInt(last.cached_input_tokens ?? last.cache_read_input_tokens);
  const cacheWriteTokens = nonNegInt(last.cache_write_input_tokens ?? last.cache_creation_input_tokens);
  const rawOutput = nonNegInt(last.output_tokens);
  const reasoning = nonNegInt(last.reasoning_output_tokens);
  const reportedTotal = nonNegInt(last.total_tokens);

  // OpenAI Responses API includes cached_input_tokens inside input_tokens.
  const inputTokens = Math.max(0, rawInput - cacheReadTokens);
  // Add reasoning_output_tokens only when explicitly excluded from output_tokens and consistent with total_tokens.
  const outputTokens =
    info?.last_usage_includes_reasoning === false && reasoning > 0 && rawInput + rawOutput + reasoning === reportedTotal
      ? rawOutput + reasoning
      : rawOutput;
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(obj.timestamp, fallbackIso);
  const tot = asObj(info?.total_token_usage);
  const callId = (
    tot && nonNegInt(tot.total_tokens) > 0
      ? `tot:${nonNegInt(tot.total_tokens)}:${nonNegInt(tot.input_tokens)}:${nonNegInt(tot.output_tokens)}`
      : typeof obj.ordinal === "number" && Number.isInteger(obj.ordinal)
        ? `ord:${obj.ordinal}`
        : `h:${stableHash(`${occurredAt}|${inputTokens}|${cacheReadTokens}|${outputTokens}`)}`
  ).slice(0, 191);

  recordCandidate(out, {
    sessionKey,
    callId,
    toolId: "codex",
    model: state.model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

function extractFromWorkBuddyObject(
  obj: Record<string, unknown>,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  if (obj.type !== "message") return;
  const pd = asObj(obj.providerData);
  const rawUsage = asObj(pd?.rawUsage);
  const pdUsage = asObj(pd?.usage);
  const msgObj = asObj(obj.message);
  const msgUsage = asObj(msgObj?.usage);
  if (!rawUsage && !pdUsage && !msgUsage) return;

  const promptDetails = asObj(rawUsage?.prompt_tokens_details);
  const rawPrompt = nonNegInt(rawUsage?.prompt_tokens ?? pdUsage?.inputTokens ?? msgUsage?.input_tokens);
  const cacheReadTokens = Math.max(
    nonNegInt(rawUsage?.cache_read_input_tokens),
    nonNegInt(rawUsage?.prompt_cache_hit_tokens),
    nonNegInt(rawUsage?.cached_tokens),
    nonNegInt(promptDetails?.cached_tokens),
  );
  const cacheWriteTokens = Math.max(
    nonNegInt(rawUsage?.cache_creation_input_tokens),
    nonNegInt(rawUsage?.prompt_cache_write_tokens),
  );
  const cacheMiss = nonNegInt(rawUsage?.prompt_cache_miss_tokens);
  const inputTokens =
    cacheMiss > 0 && cacheMiss + cacheReadTokens === rawPrompt ? cacheMiss : Math.max(0, rawPrompt - cacheReadTokens);
  const outputTokens = nonNegInt(rawUsage?.completion_tokens ?? pdUsage?.outputTokens ?? msgUsage?.output_tokens);
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(obj.timestamp, fallbackIso);
  const model = cleanModel(pd?.model ?? pd?.requestModelId ?? msgObj?.model);
  const callId = (
    (typeof pd?.traceId === "string" && pd.traceId.trim()) ||
    (typeof pd?.messageId === "string" && pd.messageId.trim()) ||
    (typeof obj.id === "string" && obj.id.trim()) ||
    `h:${stableHash(`${occurredAt}|${model}|${inputTokens}|${cacheReadTokens}|${outputTokens}`)}`
  ).slice(0, 191);

  recordCandidate(out, {
    sessionKey,
    callId,
    toolId: "workbuddy",
    model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

function extractFromOpenClawObject(
  obj: Record<string, unknown>,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  if (obj.type !== "message") return;
  let msg = asObj(obj.message);
  if (!msg && typeof obj.message === "string" && obj.message.trim().startsWith("{")) {
    try {
      msg = asObj(JSON.parse(obj.message));
    } catch {
      msg = null;
    }
  }
  if (!msg || msg.role !== "assistant") return;
  const usage = asObj(msg.usage);
  if (!usage) return;

  const inputTokens = nonNegInt(usage.input ?? usage.input_tokens ?? usage.prompt_tokens);
  const cacheReadTokens = nonNegInt(usage.cacheRead ?? usage.cache_read_input_tokens);
  const cacheWriteTokens = nonNegInt(usage.cacheWrite ?? usage.cache_creation_input_tokens);
  const outputTokens = nonNegInt(usage.output ?? usage.output_tokens ?? usage.completion_tokens);
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(msg.timestamp ?? obj.timestamp, fallbackIso);
  const model = cleanModel(msg.model);
  const callId = (
    (typeof msg.responseId === "string" && msg.responseId.trim()) ||
    (typeof obj.id === "string" && obj.id.trim()) ||
    `h:${stableHash(`${occurredAt}|${model}|${inputTokens}|${cacheReadTokens}|${outputTokens}`)}`
  ).slice(0, 191);

  recordCandidate(out, {
    sessionKey,
    callId,
    toolId: "openclaw",
    model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

function extractFromGeminiJson(
  rawContent: string,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return;
  }
  const root = asObj(parsed);
  if (!root) return;
  const msgs = Array.isArray(root.messages) ? root.messages : Array.isArray(parsed) ? parsed : [root];
  for (let idx = 0; idx < msgs.length; idx++) {
    const m = asObj(msgs[idx]);
    if (!m) continue;
    const tok = asObj(m.tokens ?? m.usageMetadata ?? m.usage);
    if (!tok) continue;
    const rawIn = nonNegInt(tok.input ?? tok.promptTokenCount ?? tok.input_tokens);
    const cacheReadTokens = nonNegInt(tok.cached ?? tok.cachedContentTokenCount ?? tok.cache_read_input_tokens);
    const cacheWriteTokens = nonNegInt(tok.cache_write ?? tok.cache_creation_input_tokens);
    const rawOut = nonNegInt(tok.output ?? tok.candidatesTokenCount ?? tok.output_tokens);
    const thoughts = nonNegInt(tok.thoughts ?? tok.thoughtsTokenCount);
    const toolTok = nonNegInt(tok.tool ?? tok.toolUsePromptTokenCount);

    const inputTokens = Math.max(0, rawIn - cacheReadTokens);
    const outputTokens = rawOut + thoughts + toolTok;
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    if (totalTokens <= 0) continue;

    const occurredAt = normalizeTimestampIso(m.timestamp ?? root.lastUpdated ?? root.startTime, fallbackIso);
    const model = cleanModel(m.model ?? root.model);
    const callId = (
      (typeof m.id === "string" && m.id.trim()) ||
      `idx:${idx}:${stableHash(`${occurredAt}|${totalTokens}`)}`
    ).slice(0, 191);

    recordCandidate(out, {
      sessionKey,
      callId,
      toolId: "gemini",
      model,
      occurredAt,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
    });
  }
}

function extractFromGenericObject(
  obj: Record<string, unknown>,
  toolId: string,
  sessionKey: string,
  fallbackIso: string,
  out: Map<string, ExtractedTokenEvent>,
): void {
  const msg = asObj(obj.message);
  const data = asObj(obj.data);
  const usage = asObj(obj.usage ?? msg?.usage ?? data?.usage ?? obj.tokens);
  if (!usage) return;

  const rawIn = nonNegInt(usage.input_tokens ?? usage.prompt_tokens ?? usage.input ?? usage.inputTokens);
  const cacheReadTokens = nonNegInt(
    usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.cached_tokens ?? usage.cacheRead ?? usage.cached,
  );
  const cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cacheWrite);
  const outputTokens = nonNegInt(usage.output_tokens ?? usage.completion_tokens ?? usage.output ?? usage.outputTokens);
  // If usage specifies total_tokens == rawIn + outputTokens while cacheReadTokens > 0, rawIn already includes cacheReadTokens.
  const reportedTotal = nonNegInt(usage.total_tokens ?? usage.totalTokens ?? usage.total);
  const inputIncludesCache = cacheReadTokens > 0 && reportedTotal > 0 && rawIn + outputTokens === reportedTotal;
  const inputTokens = inputIncludesCache ? Math.max(0, rawIn - cacheReadTokens) : rawIn;
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (totalTokens <= 0) return;

  const occurredAt = normalizeTimestampIso(obj.timestamp ?? obj.created_at ?? data?.timestamp, fallbackIso);
  const model = cleanModel(obj.model ?? msg?.model ?? data?.model);
  const callId = (
    (typeof msg?.id === "string" && msg.id.trim()) ||
    (typeof obj.id === "string" && obj.id.trim()) ||
    (typeof obj.uuid === "string" && obj.uuid.trim()) ||
    `h:${stableHash(`${occurredAt}|${model}|${inputTokens}|${cacheReadTokens}|${cacheWriteTokens}|${outputTokens}`)}`
  ).slice(0, 191);

  recordCandidate(out, {
    sessionKey,
    callId,
    toolId,
    model,
    occurredAt,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  });
}

/** Extract deduplicated per-call token usage events from a raw conversation file or incremental delta slice. */
export function extractTokenUsageEvents(params: ExtractTokenUsageParams): ExtractedTokenEvent[] {
  const { toolId, contentType, relativePath, content, sessionId, fallbackTimestamp, userId } = params;
  if (!content || SKIP_TOKEN_TOOLS.has(toolId)) return [];
  if (isCodexExternalImportContent(toolId, content)) return [];

  // Quick pre-check avoids JSON scanning on slices that contain no token telemetry at all.
  if (
    !content.includes("token") &&
    !content.includes("Token") &&
    !content.includes("usage") &&
    !content.includes("Usage")
  ) {
    return [];
  }

  const fallbackIso = normalizeTimestampIso(fallbackTimestamp, new Date().toISOString());
  const sessionKey = deriveCanonicalSessionKey(toolId, relativePath, sessionId, userId);
  const events = new Map<string, ExtractedTokenEvent>();

  if (contentType === "json" && toolId === "gemini") {
    extractFromGeminiJson(content, sessionKey, fallbackIso, events);
    return [...events.values()];
  }

  if (contentType === "json" && toolId === "hermes") {
    try {
      const parsed = JSON.parse(content);
      const root = asObj(parsed);
      const msgs = Array.isArray(root?.messages) ? root.messages : [];
      for (const m of msgs) {
        const rec = asObj(m);
        if (rec) extractFromGenericObject(rec, toolId, sessionKey, fallbackIso, events);
      }
      if (root) extractFromGenericObject(root, toolId, sessionKey, fallbackIso, events);
    } catch {
      return [];
    }
    return [...events.values()];
  }

  if (contentType !== "jsonl" && contentType !== "json") return [];

  const codexState = { model: "" };
  for (const rawJson of iterJsonObjects(content)) {
    let obj: Record<string, unknown> | null = null;
    try {
      obj = asObj(JSON.parse(rawJson));
    } catch {
      continue;
    }
    if (!obj) continue;

    if (toolId === "claude_code") {
      extractFromClaudeObject(obj, sessionKey, fallbackIso, events);
    } else if (toolId === "antigravity") {
      extractFromAntigravityObject(obj, sessionKey, fallbackIso, events);
    } else if (toolId === "codex") {
      extractFromCodexObject(obj, sessionKey, fallbackIso, codexState, events);
    } else if (toolId === "workbuddy") {
      extractFromWorkBuddyObject(obj, sessionKey, fallbackIso, events);
    } else if (toolId === "openclaw") {
      extractFromOpenClawObject(obj, sessionKey, fallbackIso, events);
    } else if (toolId === "gemini") {
      extractFromGeminiJson(rawJson, sessionKey, fallbackIso, events);
    } else {
      extractFromGenericObject(obj, toolId, sessionKey, fallbackIso, events);
    }
  }

  return [...events.values()];
}

export interface PersistTokenUsageParams {
  db: Db;
  events: ExtractedTokenEvent[];
  documentId?: string | null;
  machineId?: string | null;
  userId?: string | null;
}

/** Idempotently batch-upsert extracted token events into `token_usage_events`. */
export async function persistTokenUsageEvents(params: PersistTokenUsageParams): Promise<number> {
  const { db, events, documentId = null, machineId = null, userId = null } = params;
  if (!events.length) return 0;

  // Canonical key order prevents AB-BA index lock deadlocks (40P01) under concurrent batch upserts.
  const ordered =
    events.length > 1
      ? [...events].sort((a, b) =>
          a.sessionKey < b.sessionKey
            ? -1
            : a.sessionKey > b.sessionKey
              ? 1
              : a.callId < b.callId
                ? -1
                : a.callId > b.callId
                  ? 1
                  : 0,
        )
      : events;

  let persisted = 0;
  for (let i = 0; i < ordered.length; i += INSERT_BATCH_SIZE) {
    const chunk = ordered.slice(i, i + INSERT_BATCH_SIZE);
    await db
      .insert(tokenUsageEvents)
      .values(
        chunk.map((e) => ({
          sessionKey: e.sessionKey,
          callId: e.callId,
          documentId,
          machineId,
          userId,
          toolId: e.toolId,
          model: e.model,
          occurredAt: e.occurredAt,
          inputTokens: e.inputTokens,
          cacheReadTokens: e.cacheReadTokens,
          cacheWriteTokens: e.cacheWriteTokens,
          outputTokens: e.outputTokens,
          totalTokens: e.totalTokens,
        })),
      )
      .onConflictDoUpdate({
        target: [tokenUsageEvents.sessionKey, tokenUsageEvents.callId],
        set: {
          // Keep the higher token count when streaming chunks update the same API call (e.g. Claude Code).
          inputTokens: sql`CASE WHEN EXCLUDED.total_tokens > ${tokenUsageEvents.totalTokens} THEN EXCLUDED.input_tokens ELSE ${tokenUsageEvents.inputTokens} END`,
          cacheReadTokens: sql`CASE WHEN EXCLUDED.total_tokens > ${tokenUsageEvents.totalTokens} THEN EXCLUDED.cache_read_tokens ELSE ${tokenUsageEvents.cacheReadTokens} END`,
          cacheWriteTokens: sql`CASE WHEN EXCLUDED.total_tokens > ${tokenUsageEvents.totalTokens} THEN EXCLUDED.cache_write_tokens ELSE ${tokenUsageEvents.cacheWriteTokens} END`,
          outputTokens: sql`CASE WHEN EXCLUDED.total_tokens > ${tokenUsageEvents.totalTokens} THEN EXCLUDED.output_tokens ELSE ${tokenUsageEvents.outputTokens} END`,
          totalTokens: sql`GREATEST(${tokenUsageEvents.totalTokens}, EXCLUDED.total_tokens)`,
          model: sql`CASE WHEN ${tokenUsageEvents.model} = '' AND EXCLUDED.model <> '' THEN EXCLUDED.model ELSE ${tokenUsageEvents.model} END`,
          documentId: sql`COALESCE(${tokenUsageEvents.documentId}, EXCLUDED.document_id)`,
          machineId: sql`COALESCE(${tokenUsageEvents.machineId}, EXCLUDED.machine_id)`,
          userId: sql`COALESCE(${tokenUsageEvents.userId}, EXCLUDED.user_id)`,
        },
      });
    persisted += chunk.length;
  }
  return persisted;
}

/** Convenience entry called from `ingestFile` (best-effort so malformed lines never block ingestion). */
export async function recordTokenUsageForIngest(
  db: Db,
  params: ExtractTokenUsageParams & { documentId: string; machineId?: string | null; userId?: string | null },
): Promise<number> {
  try {
    const events = extractTokenUsageEvents(params);
    if (!events.length) return 0;
    return await persistTokenUsageEvents({
      db,
      events,
      documentId: params.documentId,
      machineId: params.machineId ?? null,
      userId: params.userId ?? null,
    });
  } catch (err) {
    logServerDiagIfUnexpected("token-usage.recordTokenUsageForIngest", err, {
      toolId: params.toolId,
      documentId: params.documentId,
    });
    return 0;
  }
}

interface BackfillCursorState {
  done?: boolean;
  last_synced_at?: string | null;
  last_id?: string | null;
  processed_docs?: number;
  persisted_events?: number;
  updated_at?: string;
}

/**
 * Gradual, WAL-friendly historical backfill: walks `documents` (without mutating `documents` rows!)
 * using a cursor in `system_settings` and idempotently populates `token_usage_events`.
 */
export async function backfillHistoricalTokenUsage(
  db: Db,
  opts?: { batchSize?: number; force?: boolean },
): Promise<{ processed_docs: number; persisted_events: number; done: boolean; skipped?: boolean }> {
  const batchSize = Math.max(1, Math.min(200, Math.trunc(opts?.batchSize ?? 40)));

  const [cursorRow] = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, BACKFILL_CURSOR_KEY))
    .limit(1);

  const cur = (cursorRow?.value && typeof cursorRow.value === "object" ? cursorRow.value : {}) as BackfillCursorState;
  if (cur.done && !opts?.force) {
    return { processed_docs: 0, persisted_events: 0, done: true, skipped: true };
  }

  const lastSyncedAt = opts?.force ? null : (cur.last_synced_at ?? null);
  const lastId = opts?.force ? null : (cur.last_id ?? null);

  const whereCond = and(
    eq(documents.category, "conversation"),
    isNotNull(documents.content),
    sql`${documents.toolId} NOT IN ('system', 'memento')`,
    sql`coalesce((${documents.metadata}->>'is_external_import')::boolean, false) = false`,
    lastSyncedAt && lastId
      ? or(
          gt(documents.syncedAt, lastSyncedAt),
          and(eq(documents.syncedAt, lastSyncedAt), sql`${documents.id} > ${lastId}::uuid`),
        )
      : undefined,
  );

  const rows = await db
    .select({
      id: documents.id,
      toolId: documents.toolId,
      contentType: documents.contentType,
      relativePath: documents.relativePath,
      content: documents.content,
      metadata: documents.metadata,
      machineId: documents.machineId,
      sourceModifiedAt: documents.sourceModifiedAt,
      syncedAt: documents.syncedAt,
      userId: machines.userId,
    })
    .from(documents)
    .leftJoin(machines, eq(documents.machineId, machines.id))
    .where(whereCond)
    .orderBy(asc(documents.syncedAt), asc(documents.id))
    .limit(batchSize);

  let persistedEvents = 0;
  for (const row of rows) {
    const md = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
    const sid = typeof md.session_id === "string" ? md.session_id : null;
    const events = extractTokenUsageEvents({
      toolId: row.toolId,
      contentType: row.contentType,
      relativePath: row.relativePath,
      content: row.content || "",
      sessionId: sid,
      fallbackTimestamp: row.sourceModifiedAt || row.syncedAt,
      userId: row.userId,
    });
    if (events.length) {
      persistedEvents += await persistTokenUsageEvents({
        db,
        events,
        documentId: row.id,
        machineId: row.machineId,
        userId: row.userId,
      });
    }
  }

  const done = rows.length < batchSize;
  const lastRow = rows[rows.length - 1];
  const nextCursor: BackfillCursorState = {
    done,
    last_synced_at: lastRow?.syncedAt ?? lastSyncedAt,
    last_id: lastRow?.id ?? lastId,
    processed_docs: (opts?.force ? 0 : (cur.processed_docs ?? 0)) + rows.length,
    persisted_events: (opts?.force ? 0 : (cur.persisted_events ?? 0)) + persistedEvents,
    updated_at: new Date().toISOString(),
  };

  await db
    .insert(systemSettings)
    .values({
      key: BACKFILL_CURSOR_KEY,
      value: nextCursor,
      updatedAt: nextCursor.updated_at!,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: {
        value: nextCursor,
        updatedAt: nextCursor.updated_at!,
      },
    });

  return { processed_docs: rows.length, persisted_events: persistedEvents, done };
}
