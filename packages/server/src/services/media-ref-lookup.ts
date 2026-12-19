// Shared media object ownership & reference lookup (`storage_object_refs` PK fast-path +
// partial-indexed `ask_conversation_turns` fallback with write-through backfill).
import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";

import type { Db } from "../db/client";
import { askConversations, storageObjectRefs } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { normalizeUuid } from "../http";
import { MEDIA_IMAGE_PREFIX } from "./storage-signing";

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

export interface FindConversationRefOptions {
  patterns: string[];
  ownerUserId?: string | null;
  conversationId?: string | null;
  useMediaPartialIndex?: boolean;
}

/**
 * Fallback lookup against `ask_conversation_turns` (constrained by `idx_ask_turns_media_refs` when applicable)
 * and legacy `ask_conversations.turns` (`turns_storage <> 'table'`).
 * Returns the first referencing conversation ID, or `null` if none matched.
 */
export async function findConversationReferencingPatterns(
  db: Db,
  opts: FindConversationRefOptions,
): Promise<string | null> {
  const patterns = opts.patterns.filter(Boolean);
  if (!patterns.length) return null;

  const turnLikeExpr =
    patterns.length === 1
      ? sql`t.payload::text LIKE ${patterns[0]}`
      : sql`(${sql.join(
          patterns.map((p) => sql`t.payload::text LIKE ${p}`),
          sql` OR `,
        )})`;

  const turnFilterExpr = opts.useMediaPartialIndex
    ? sql`${askTurnsMediaRefPredicateForAlias("t")} AND ${turnLikeExpr}`
    : turnLikeExpr;

  const legacyJsonLikeExpr =
    patterns.length === 1
      ? sql`${askConversations.turns}::text LIKE ${patterns[0]}`
      : or(...patterns.map((p) => sql`${askConversations.turns}::text LIKE ${p}`))!;

  const conds: SQL[] = [
    or(
      sql`EXISTS (
        SELECT 1 FROM ask_conversation_turns t
        WHERE t.conversation_id = ${askConversations.id}
          AND ${turnFilterExpr}
      )`,
      and(ne(askConversations.turnsStorage, "table"), legacyJsonLikeExpr),
    )!,
  ];
  if (opts.ownerUserId) conds.unshift(eq(askConversations.userId, opts.ownerUserId));
  if (opts.conversationId) conds.unshift(eq(askConversations.id, opts.conversationId));

  const [convRow] = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(and(...conds))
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

  const patterns = buildImageMediaPatterns(normalizedKey);
  const convId = await findConversationReferencingPatterns(db, {
    patterns,
    ownerUserId: userId,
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
