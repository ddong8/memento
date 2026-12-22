// Shared media object ownership & reference lookup (`storage_object_refs` PK fast-path +
// partial-indexed `ask_conversation_turns` fallback with write-through backfill).
import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";

import type { Db } from "../db/client";
import { askConversations, askConversationTurns, storageObjectRefs } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { normalizeUuid } from "../http";
import { MEDIA_FILE_PREFIX, MEDIA_IMAGE_PREFIX, MEDIA_VIDEO_PREFIX } from "./storage-signing";

/**
 * Exact PostgreSQL IMMUTABLE predicate used by partial index `idx_ask_turns_media_refs`
 * on `ask_conversation_turns (conversation_id, turn_index)`.
 * Every operator/function here (`jsonb -> text`, `jsonb ->> text`, `coalesce`, `position`)
 * is IMMUTABLE in PostgreSQL 16 and strictly matches the query planner predicate.
 */
export const ASK_TURNS_MEDIA_REFS_INDEX_WHERE =
  "((payload->'images') IS NOT NULL OR (payload->'attachments') IS NOT NULL OR (payload->'files') IS NOT NULL OR position('/api/media/' in coalesce(payload->>'content', '')) > 0)";

export const IDX_ASK_TURNS_MEDIA_REFS_SQL =
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_turns_media_refs ON ask_conversation_turns (conversation_id, turn_index) WHERE ${ASK_TURNS_MEDIA_REFS_INDEX_WHERE}`;

/**
 * Returns the SQL predicate aligned with `idx_ask_turns_media_refs` for an aliased
 * `ask_conversation_turns` table reference (default alias `t`).
 */
export function askTurnsMediaRefPredicateForAlias(alias = "t"): SQL {
  const col = sql.raw(`${alias}.payload`);
  return sql`((${col}->'images') IS NOT NULL OR (${col}->'attachments') IS NOT NULL OR (${col}->'files') IS NOT NULL OR position('/api/media/' in coalesce(${col}->>'content', '')) > 0)`;
}

/**
 * Returns the SQL predicate aligned with `idx_ask_turns_media_refs` for a Drizzle column reference.
 */
export function askTurnsMediaRefPredicateForColumn(payloadCol: unknown): SQL {
  return sql`((${payloadCol}->'images') IS NOT NULL OR (${payloadCol}->'attachments') IS NOT NULL OR (${payloadCol}->'files') IS NOT NULL OR position('/api/media/' in coalesce(${payloadCol}->>'content', '')) > 0)`;
}

/**
 * Whether references to `objectKey` in `ask_conversation_turns` are guaranteed to live inside
 * `images`, `attachments`, `files`, or `/api/media/...` links in `content` (covered by `idx_ask_turns_media_refs`).
 */
export function isPartialMediaIndexCoveredKey(objectKey: string): boolean {
  return (
    objectKey.startsWith("images/") ||
    objectKey.startsWith("files/u/") ||
    objectKey.startsWith("videos/u/")
  );
}

/**
 * Extracts the owning conversation UUID from `chat-images/<uid>/<convId>/<file>` or
 * `chat-attachments/<uid>/<convId>/<file>` so GC lookups hit the `(conversation_id, turn_index)` PK directly.
 */
export function extractChatScopedConversationId(objectKey: string): string | null {
  if (!objectKey.startsWith("chat-images/") && !objectKey.startsWith("chat-attachments/")) return null;
  const parts = objectKey.split("/");
  return parts.length >= 4 ? normalizeUuid(parts[2]) : null;
}

/**
 * Builds the `LIKE` patterns matching both full (`/api/media/image/images/...`) and
 * short (`/api/media/image/...`) URLs for an image storage key.
 */
export function buildImageMediaPatterns(normalizedKey: string): string[] {
  const shortKey = normalizedKey.startsWith("images/") ? normalizedKey.slice("images/".length) : normalizedKey;
  const fullPattern = `%${MEDIA_IMAGE_PREFIX}${normalizedKey}%`;
  const shortPattern = `%${MEDIA_IMAGE_PREFIX}${shortKey}%`;
  return fullPattern === shortPattern ? [fullPattern] : [fullPattern, shortPattern];
}

/**
 * Builds lookup `LIKE` patterns for any media object key (`images/`, `files/u/`, `videos/u/`,
 * `chat-images/`, `chat-attachments/`).
 */
export function buildMediaRefPatterns(normalizedKey: string): string[] {
  if (normalizedKey.startsWith("chat-images/")) {
    const parts = normalizedKey.split("/");
    const tail = parts.slice(2).join("/");
    return tail ? [`%${tail}%`] : [];
  }
  if (normalizedKey.startsWith("chat-attachments/")) {
    const parts = normalizedKey.split("/");
    const tail = parts.slice(2).join("/").replace(/\.ref$/i, "");
    return tail ? [`%${tail}%`] : [];
  }
  if (normalizedKey.startsWith("files/u/")) {
    return [`%${MEDIA_FILE_PREFIX}${normalizedKey}%`];
  }
  if (normalizedKey.startsWith("videos/u/")) {
    return [`%${MEDIA_VIDEO_PREFIX}${normalizedKey}%`];
  }
  return buildImageMediaPatterns(normalizedKey);
}

export interface FindConversationRefOptions {
  patterns: string[];
  ownerUserId?: string | null;
  conversationId?: string | null;
  /** Optional raw storage key; when `chat-images/` or `chat-attachments/`, auto-extracts `conversationId` for PK lookup. */
  objectKey?: string | null;
  useMediaPartialIndex?: boolean;
}

const LEGACY_TURNS_CACHE_TTL_MS = 60_000;
const legacyTurnsCache = new WeakMap<object, { hasLegacy: boolean; expiresAt: number; gen: number }>();
let legacyTurnsCacheGen = 0;

export function resetLegacyTurnsCacheForTests(): void {
  legacyTurnsCacheGen += 1;
}

/**
 * Checks via partial index `idx_ask_conv_turns_storage_legacy` (`WHERE turns_storage <> 'table'`)
 * whether any legacy JSONB conversations still exist. Result is cached per DB handle for 60 s so
 * once all conversations live in `ask_conversation_turns`, fallback lookups never touch `ask_conversations.turns`.
 */
export async function hasLegacyJsonbConversations(db: Db): Promise<boolean> {
  const now = Date.now();
  const cached = legacyTurnsCache.get(db as object);
  if (cached && cached.gen === legacyTurnsCacheGen && cached.expiresAt > now) {
    return cached.hasLegacy;
  }
  const [row] = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(ne(askConversations.turnsStorage, "table"))
    .limit(1);
  const hasLegacy = Boolean(row?.id);
  legacyTurnsCache.set(db as object, {
    hasLegacy,
    expiresAt: now + LEGACY_TURNS_CACHE_TTL_MS,
    gen: legacyTurnsCacheGen,
  });
  return hasLegacy;
}

/**
 * Two-phase fallback lookup:
 * 1) Queries `ask_conversation_turns` directly — when `useMediaPartialIndex` is enabled, PostgreSQL drives
 *    straight off `idx_ask_turns_media_refs` without an `OR` against `ask_conversations.turns`.
 * 2) Only on miss AND when `hasLegacyJsonbConversations(db)` confirms `turns_storage <> 'table'` rows exist,
 *    queries legacy `ask_conversations.turns` using `idx_ask_conv_turns_storage_legacy`.
 * Returns the first referencing conversation ID, or `null` if none matched.
 */
export async function findConversationReferencingPatterns(
  db: Db,
  opts: FindConversationRefOptions,
): Promise<string | null> {
  const patterns = opts.patterns.filter(Boolean);
  if (!patterns.length) return null;

  const scopedConvId =
    opts.conversationId ?? (opts.objectKey ? extractChatScopedConversationId(opts.objectKey) : null);

  const turnLikeExpr =
    patterns.length === 1
      ? sql`${askConversationTurns.payload}::text LIKE ${patterns[0]}`
      : or(...patterns.map((p) => sql`${askConversationTurns.payload}::text LIKE ${p}`))!;

  const turnConds: SQL[] = [];
  if (scopedConvId) {
    // Hits composite PK `(conversation_id, turn_index)` directly instead of an unindexed full-table LIKE scan.
    turnConds.push(eq(askConversationTurns.conversationId, scopedConvId));
  }
  if (opts.useMediaPartialIndex) {
    turnConds.push(askTurnsMediaRefPredicateForColumn(askConversationTurns.payload));
  }
  turnConds.push(turnLikeExpr);
  if (opts.ownerUserId) {
    turnConds.push(
      sql`EXISTS (
        SELECT 1 FROM ask_conversations c
        WHERE c.id = ${askConversationTurns.conversationId}
          AND c.user_id = ${opts.ownerUserId}::uuid
      )`,
    );
  }

  const [turnRow] = await db
    .select({ id: askConversationTurns.conversationId })
    .from(askConversationTurns)
    .where(and(...turnConds))
    .limit(1);
  if (turnRow?.id) return String(turnRow.id);

  // Skip legacy `ask_conversations.turns::text LIKE` completely when no legacy rows exist.
  if (!(await hasLegacyJsonbConversations(db))) {
    return null;
  }

  const legacyJsonLikeExpr =
    patterns.length === 1
      ? sql`${askConversations.turns}::text LIKE ${patterns[0]}`
      : or(...patterns.map((p) => sql`${askConversations.turns}::text LIKE ${p}`))!;

  const legacyConds: SQL[] = [ne(askConversations.turnsStorage, "table"), legacyJsonLikeExpr];
  if (opts.ownerUserId) legacyConds.unshift(eq(askConversations.userId, opts.ownerUserId));
  if (scopedConvId) legacyConds.unshift(eq(askConversations.id, scopedConvId));

  const [convRow] = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(and(...legacyConds))
    .limit(1);

  return convRow?.id ? String(convRow.id) : null;
}

export interface WriteThroughMediaRefInput {
  objectKey: string;
  ownerUserId?: string | null;
  refId: string;
  refType?: string;
}

/**
 * Best-effort write-through backfill into `storage_object_refs` using `ON CONFLICT DO NOTHING`
 * so subsequent requests resolve via O(1) primary-key lookup and never repeat fallback scans.
 */
export async function writeThroughMediaRef(db: Db, input: WriteThroughMediaRefInput): Promise<boolean> {
  const cleanKey = String(input.objectKey || "").replace(/^\/+/, "").trim();
  const cleanRefId = String(input.refId || "").trim().slice(0, 128);
  if (!cleanKey || !cleanRefId || cleanKey.includes("..") || cleanKey.includes("\x00")) return false;
  if (!db || typeof (db as { insert?: unknown }).insert !== "function") return false;

  try {
    await db
      .insert(storageObjectRefs)
      .values({
        objectKey: cleanKey,
        ownerUserId: normalizeUuid(input.ownerUserId ?? null),
        refType: String(input.refType || "conversation").slice(0, 32),
        refId: cleanRefId,
      })
      .onConflictDoNothing({ target: storageObjectRefs.objectKey });
    return true;
  } catch (err) {
    logServerDiagIfUnexpected("mediaRefLookup.writeThrough", err, { objectKey: cleanKey });
    return false;
  }
}

export interface HasUserMediaObjectRefOptions {
  userId: string;
  normalizedKey: string;
  /** Whether to fall back to scanning caller's own `ask_conversation_turns` / legacy `ask_conversations`. */
  allowConversationFallback?: boolean;
}

/**
 * Checks whether `userId` owns or references `normalizedKey`:
 * 1) O(1) lookup against `storage_object_refs`.
 * 2) When missed and `allowConversationFallback` is true, scans only the tiny `idx_ask_turns_media_refs`
 *    partial-index subset of `ask_conversation_turns` (plus legacy `turns_storage <> 'table'`).
 * 3) On fallback hit, performs a best-effort write-through into `storage_object_refs` (`ON CONFLICT DO NOTHING`).
 */
export async function hasUserMediaObjectRef(db: Db, opts: HasUserMediaObjectRefOptions): Promise<boolean> {
  const { userId, normalizedKey, allowConversationFallback = false } = opts;

  const [refRow] = await db
    .select({ objectKey: storageObjectRefs.objectKey })
    .from(storageObjectRefs)
    .where(and(eq(storageObjectRefs.objectKey, normalizedKey), eq(storageObjectRefs.ownerUserId, userId)))
    .limit(1);
  if (refRow) return true;

  if (!allowConversationFallback) return false;

  const scopedConvId = extractChatScopedConversationId(normalizedKey);
  const patterns = buildMediaRefPatterns(normalizedKey);
  const convId = await findConversationReferencingPatterns(db, {
    patterns,
    ownerUserId: userId,
    conversationId: scopedConvId,
    objectKey: normalizedKey,
    useMediaPartialIndex: isPartialMediaIndexCoveredKey(normalizedKey),
  });
  if (!convId) return false;

  await writeThroughMediaRef(db, {
    objectKey: normalizedKey,
    ownerUserId: userId,
    refId: convId,
    refType: "conversation",
  });
  return true;
}
