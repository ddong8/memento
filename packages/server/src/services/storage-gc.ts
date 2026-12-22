// Storage reference index (`storage_object_refs`), media key extraction, conversation cleanup & bounded orphan GC.
import { readdir, stat } from "node:fs/promises";

import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { and, inArray, ne, sql, type SQL } from "drizzle-orm";
import type Redis from "ioredis";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { askConversations, askConversationTurns, storageObjectRefs } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import {
  askTurnsMediaRefPredicateForColumn,
  extractChatScopedConversationId,
  findConversationReferencingPatterns,
  isPartialMediaIndexCoveredKey,
} from "./media-ref-lookup";
import { safeResolveUnder } from "./storage-local";
import { deleteObject, getS3Client } from "./storage-s3";
import {
  FILE_LINK_RE,
  fileMediaKey,
  IMAGE_LINK_RE,
  MEDIA_FILE_PREFIX,
  MEDIA_IMAGE_PREFIX,
  MEDIA_VIDEO_PREFIX,
  mediaKey,
  VIDEO_LINK_RE,
  videoMediaKey,
} from "./storage-signing";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

const CHAT_IMG_PATH_RE = /(?:\/tmp\/memento_images|\/data2\/memento\/images)\/([A-Za-z0-9_-]{1,80})\/(image_[A-Za-z0-9_]{1,40}\.(?:png|jpe?g|webp|gif|bmp|avif))/gi;
const CHAT_ATT_PATH_RE = /(?:\/tmp\/memento_attachments|\/data2\/memento\/attachments)\/([A-Za-z0-9_-]{1,80})\/(att_[A-Za-z0-9_.-]{1,96})/gi;
const RAW_CHAT_IMG_KEY_RE = /\bchat-images\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_.-]{1,96}/g;
const RAW_CHAT_ATT_KEY_RE = /\bchat-attachments\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_.-]{1,120}/g;
const CONTENT_ADDRESSED_IMG_RE = /^images\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{2,5}$/i;

export const ORPHAN_GC_PREFIXES = [
  "files/u/",
  "images/",
  "videos/u/",
  "chat-images/",
  "chat-attachments/",
] as const;

const GC_CURSOR_REDIS_PREFIX = "memento:gc:s3_cursor:";
const GC_CURSOR_TTL_SECONDS = 7 * 86400;
const LEGACY_LIKE_FALLBACK_BUDGET = 25;

export const STORAGE_REFS_BACKFILLED_KEY = "memento:gc:refs_backfilled_v1";

/**
 * Recursively extracts all referenced media/upload storage object keys
 * (`files/u/...`, `images/...`, `videos/u/...`, `chat-images/...`, `chat-attachments/...`)
 * from an arbitrary turn payload or nested JSON value.
 */
export function extractStorageKeysFromValue(value: unknown, userId?: string | null): string[] {
  const keys = new Set<string>();
  const visited = new WeakSet<object>();

  const scanString = (text: string) => {
    if (!text) return;
    if (text.includes(MEDIA_VIDEO_PREFIX)) {
      for (const m of text.matchAll(VIDEO_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
          if (k.startsWith("videos/u/")) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanString.L64", diagErr);
        }
      }
    }
    if (text.includes(MEDIA_IMAGE_PREFIX)) {
      for (const m of text.matchAll(IMAGE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
          if (k.startsWith("images/")) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanString.L75", diagErr);
        }
      }
    }
    if (text.includes(MEDIA_FILE_PREFIX)) {
      for (const m of text.matchAll(FILE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
          if (k.startsWith("files/u/")) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanString.L86", diagErr);
        }
      }
    }
    if (userId && (text.includes("/tmp/memento_images/") || text.includes("/data2/memento/images/"))) {
      for (const m of text.matchAll(CHAT_IMG_PATH_RE)) {
        keys.add(`chat-images/${userId}/${m[1]}/${m[2]!.toLowerCase()}`);
      }
    }
    if (userId && (text.includes("/tmp/memento_attachments/") || text.includes("/data2/memento/attachments/"))) {
      for (const m of text.matchAll(CHAT_ATT_PATH_RE)) {
        keys.add(`chat-attachments/${userId}/${m[1]}/${m[2]!.toLowerCase()}.ref`);
      }
    }
    if (text.includes("chat-images/")) {
      for (const m of text.matchAll(RAW_CHAT_IMG_KEY_RE)) {
        const k = m[0];
        if (!k.includes("..")) keys.add(k);
      }
    }
    if (text.includes("chat-attachments/")) {
      for (const m of text.matchAll(RAW_CHAT_ATT_KEY_RE)) {
        const k = m[0];
        if (!k.includes("..")) keys.add(k);
      }
    }
  };

  const walk = (v: unknown, depth: number) => {
    if (v === null || v === undefined || depth > 12) return;
    if (typeof v === "string") {
      scanString(v);
      return;
    }
    if (typeof v !== "object") return;
    if (visited.has(v)) return;
    visited.add(v);
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    for (const child of Object.values(v as Record<string, unknown>)) {
      walk(child, depth + 1);
    }
  };

  walk(value, 0);
  return [...keys];
}

/** Extract storage keys owned by a conversation's turns (user-scoped videos, files, chat-images & attachment refs). */
export function extractConversationMediaKeys(turns: unknown, userId?: string | null): string[] {
  if (!Array.isArray(turns)) return [];
  const keys = new Set<string>();
  const safeUid = userId ? String(userId).replace(/[^A-Za-z0-9_-]/g, "") : "";
  const scanText = (text: string) => {
    if (!text) return;
    if (text.includes(MEDIA_VIDEO_PREFIX)) {
      for (const m of text.matchAll(VIDEO_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
          // Only auto-delete user-scoped videos belonging to this user when userId is known.
          if (!safeUid || k.startsWith(`videos/u/${safeUid}/`)) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanText.L151", diagErr);
        }
      }
    }
    if (text.includes(MEDIA_IMAGE_PREFIX)) {
      for (const m of text.matchAll(IMAGE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
          if (safeUid && k.startsWith(`images/u/${safeUid}/`)) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanText.L162", diagErr);
        }
      }
    }
    if (text.includes(MEDIA_FILE_PREFIX)) {
      for (const m of text.matchAll(FILE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
          if (safeUid && k.startsWith(`files/u/${safeUid}/`)) keys.add(k);
        } catch (diagErr) {
          logServerDiag("storage-gc.scanText.L173", diagErr);
        }
      }
    }
    if (userId && (text.includes("/tmp/memento_images/") || text.includes("/data2/memento/images/"))) {
      for (const m of text.matchAll(CHAT_IMG_PATH_RE)) {
        keys.add(`chat-images/${userId}/${m[1]}/${m[2]!.toLowerCase()}`);
      }
    }
    if (userId && (text.includes("/tmp/memento_attachments/") || text.includes("/data2/memento/attachments/"))) {
      for (const m of text.matchAll(CHAT_ATT_PATH_RE)) {
        keys.add(`chat-attachments/${userId}/${m[1]}/${m[2]!.toLowerCase()}.ref`);
      }
    }
  };
  for (const t of turns) {
    if (!t || typeof t !== "object") continue;
    const rec = t as Record<string, unknown>;
    if (typeof rec.content === "string") scanText(rec.content);
    if (Array.isArray(rec.images)) {
      for (const img of rec.images) {
        if (typeof img === "string") scanText(img);
      }
    }
    if (Array.isArray(rec.attachments)) {
      for (const att of rec.attachments) {
        if (att && typeof att === "object") {
          const a = att as Record<string, unknown>;
          if (typeof a.url === "string") scanText(a.url);
          if (typeof a.local_path === "string") scanText(a.local_path);
        }
      }
    }
  }
  return [...keys];
}

/** Extract content-addressed pasted image keys (`images/<h2>/<sha256>.<ext>`) referenced by turns. */
export function extractContentAddressedImageKeys(turns: unknown): string[] {
  if (!Array.isArray(turns)) return [];
  const keys = new Set<string>();
  const scanText = (text: string) => {
    if (!text || !text.includes(MEDIA_IMAGE_PREFIX)) return;
    for (const m of text.matchAll(IMAGE_LINK_RE)) {
      const path = m[0].split("?", 1)[0]!;
      try {
        const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
        if (CONTENT_ADDRESSED_IMG_RE.test(k)) keys.add(k);
      } catch (diagErr) {
        logServerDiag("storage-gc.scanText.L222", diagErr);
      }
    }
  };
  for (const t of turns) {
    if (!t || typeof t !== "object") continue;
    const rec = t as Record<string, unknown>;
    if (typeof rec.content === "string") scanText(rec.content);
    if (Array.isArray(rec.images)) {
      for (const img of rec.images) {
        if (typeof img === "string") scanText(img);
      }
    }
  }
  return [...keys];
}

export interface StorageObjectRefInput {
  objectKey: string;
  ownerUserId?: string | null;
  refType: string;
  refId: string;
}

/**
 * Best-effort upsert into `storage_object_refs` so orphan GC performs O(1) primary-key lookups
 * instead of full-table `ask_conversation_turns.payload::text LIKE` scans.
 */
export async function recordStorageObjectRefs(
  db: Db | null | undefined,
  entries: StorageObjectRefInput[],
): Promise<number> {
  if (!db || !entries.length) return 0;
  const dedup = new Map<string, { objectKey: string; ownerUserId: string | null; refType: string; refId: string }>();
  for (const e of entries) {
    const cleanKey = String(e.objectKey || "").replace(/^\/+/, "").trim();
    if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) continue;
    dedup.set(cleanKey, {
      objectKey: cleanKey,
      ownerUserId: normalizeUuid(e.ownerUserId ?? null),
      refType: String(e.refType || "upload").slice(0, 32),
      refId: String(e.refId || "").slice(0, 128),
    });
  }
  if (!dedup.size) return 0;
  const rows = [...dedup.values()];
  try {
    await db
      .insert(storageObjectRefs)
      .values(rows)
      .onConflictDoUpdate({
        target: storageObjectRefs.objectKey,
        set: {
          ownerUserId: sql`COALESCE(excluded.owner_user_id, ${storageObjectRefs.ownerUserId})`,
          refType: sql`excluded.ref_type`,
          refId: sql`excluded.ref_id`,
        },
      });
    return rows.length;
  } catch (err) {
    logWarnThrottled("storage:record-refs", "storage_object_refs upsert failed", { count: rows.length, err: formatErr(err) });
    return 0;
  }
}

export async function deleteStorageObjectRefs(
  db: Db | null | undefined,
  keys: string[],
): Promise<number> {
  if (!db || !keys.length) return 0;
  const clean = [...new Set(keys.map((k) => String(k || "").replace(/^\/+/, "").trim()).filter(Boolean))];
  if (!clean.length) return 0;
  try {
    await db.delete(storageObjectRefs).where(inArray(storageObjectRefs.objectKey, clean));
    return clean.length;
  } catch (err) {
    logWarnThrottled("storage:delete-refs", "storage_object_refs delete failed", { count: clean.length, err: formatErr(err) });
    return 0;
  }
}

export async function syncConversationStorageRefs(
  db: Db | null | undefined,
  convId: string,
  userId: string | null | undefined,
  turns: unknown,
): Promise<number> {
  if (!db || !convId) return 0;
  const scoped = extractConversationMediaKeys(turns, userId);
  const contentImgs = extractContentAddressedImageKeys(turns);
  const allKeys = [...new Set([...scoped, ...contentImgs])];
  if (!allKeys.length) return 0;
  return recordStorageObjectRefs(
    db,
    allKeys.map((objectKey) => ({
      objectKey,
      ownerUserId: userId ?? null,
      refType: "conversation",
      refId: convId,
    })),
  );
}

const BATCH_TURN_SCAN_CAP = 200;
const BATCH_LEGACY_SCAN_CAP = 50;

/**
 * Cleans up media referenced by deleted/rewound conversation turns.
 * For content-addressed pasted images (`images/<h2>/<sha256>.<ext>`):
 * 1) Performs a single O(1) batch primary-key lookup in `storage_object_refs` (+ live `ask_conversations` PK check)
 *    to immediately skip images still owned by another live conversation or resource.
 * 2) For any remaining unresolved keys, runs AT MOST ONE batched `LIKE ANY(...)` check instead of an O(N)
 *    per-image full-table JSONB scan loop, and backfills `storage_object_refs` for hits.
 */
export async function cleanupConversationMedia(
  settings: Settings,
  turns: unknown,
  userId?: string | null,
  opts?: { db?: Db; excludeConvId?: string | null; extraKeys?: string[] },
): Promise<number> {
  const keySet = new Set(extractConversationMediaKeys(turns, userId));
  const contentImgSet = new Set(opts?.db ? extractContentAddressedImageKeys(turns) : []);
  if (Array.isArray(opts?.extraKeys) && opts.extraKeys.length) {
    const safeUid = userId ? String(userId).replace(/[^A-Za-z0-9_-]/g, "") : "";
    for (const rawKey of opts.extraKeys) {
      const k = String(rawKey || "").replace(/^\/+/, "").trim();
      if (!k || k.includes("..") || k.includes("\x00")) continue;
      if (CONTENT_ADDRESSED_IMG_RE.test(k)) {
        if (opts?.db) contentImgSet.add(k);
      } else if (
        (safeUid && (k.startsWith(`videos/u/${safeUid}/`) || k.startsWith(`images/u/${safeUid}/`) || k.startsWith(`files/u/${safeUid}/`))) ||
        (userId && (k.startsWith(`chat-images/${userId}/`) || k.startsWith(`chat-attachments/${userId}/`)))
      ) {
        keySet.add(k);
      }
    }
  }
  const keys = [...keySet];
  const contentImgKeys = [...contentImgSet];
  if (!keys.length && !contentImgKeys.length) return 0;

  let removed = 0;
  if (keys.length) {
    const results = await Promise.allSettled(keys.map((k) => deleteObject(settings, k)));
    removed += results.filter((r) => r.status === "fulfilled" && r.value).length;
    await deleteStorageObjectRefs(opts?.db, keys);
  }

  if (opts?.db && contentImgKeys.length) {
    const db = opts.db;
    const excludeId = normalizeUuid(opts.excludeConvId ?? null);
    const stillUsed = new Set<string>();
    const refBackfills: StorageObjectRefInput[] = [];

    try {
      // Step 1: O(1) batch PK lookup in `storage_object_refs`
      const refRows = (await db
        .select({
          objectKey: storageObjectRefs.objectKey,
          refType: storageObjectRefs.refType,
          refId: storageObjectRefs.refId,
        })
        .from(storageObjectRefs)
        .where(inArray(storageObjectRefs.objectKey, contentImgKeys))
        .limit(contentImgKeys.length)) as Array<{ objectKey?: string; refType?: string; refId?: string }>;

      const convRefByKey = new Map<string, string>();
      const otherConvIds = new Set<string>();
      for (const r of refRows) {
        if (!r || typeof r.objectKey !== "string" || !contentImgKeys.includes(r.objectKey)) continue;
        if (r.refType && r.refType !== "conversation") {
          stillUsed.add(r.objectKey);
          continue;
        }
        const refCid = normalizeUuid(r.refId ?? null);
        if (refCid && refCid !== excludeId) {
          convRefByKey.set(r.objectKey, refCid);
          otherConvIds.add(refCid);
        }
      }

      if (otherConvIds.size > 0) {
        const liveRows = (await db
          .select({ id: askConversations.id })
          .from(askConversations)
          .where(inArray(askConversations.id, [...otherConvIds]))
          .limit(otherConvIds.size)) as Array<{ id?: string }>;
        const liveIds = new Set(liveRows.map((r) => String(r?.id ?? "")).filter(Boolean));
        for (const [objKey, refCid] of convRefByKey) {
          if (liveIds.has(refCid)) stillUsed.add(objKey);
        }
      }

      // Step 2: Single batched check for any remaining unresolved keys (replaces O(N) per-key full-table LIKE loop)
      const unresolved = contentImgKeys.filter((k) => !stillUsed.has(k));
      if (unresolved.length > 0) {
        const unresolvedSet = new Set(unresolved);
        const patterns: string[] = [];
        for (const imgKey of unresolved) {
          const shortKey = imgKey.startsWith("images/") ? imgKey.slice("images/".length) : imgKey;
          patterns.push(`%${MEDIA_IMAGE_PREFIX}${imgKey}%`, `%${MEDIA_IMAGE_PREFIX}${shortKey}%`);
        }
        const patternArraySql = sql`ARRAY[${sql.join(patterns.map((p) => sql`${p}`), sql`, `)}]::text[]`;

        const turnConds: SQL[] = [
          askTurnsMediaRefPredicateForColumn(askConversationTurns.payload),
          sql`${askConversationTurns.payload}::text LIKE ANY(${patternArraySql})`,
        ];
        if (excludeId) turnConds.push(ne(askConversationTurns.conversationId, excludeId));
        const matchedTurns = (await db
          .select({
            conversationId: askConversationTurns.conversationId,
            payload: askConversationTurns.payload,
          })
          .from(askConversationTurns)
          .where(and(...turnConds))
          .limit(BATCH_TURN_SCAN_CAP)) as Array<{ conversationId?: string; payload?: unknown; id?: string }>;

        if (matchedTurns.length >= BATCH_TURN_SCAN_CAP) {
          for (const k of unresolved) stillUsed.add(k);
        } else {
          for (const row of matchedTurns) {
            if (row && "payload" in row && row.payload !== undefined) {
              for (const hitKey of extractContentAddressedImageKeys([row.payload])) {
                if (unresolvedSet.has(hitKey)) {
                  stillUsed.add(hitKey);
                  if (row.conversationId) {
                    refBackfills.push({ objectKey: hitKey, ownerUserId: userId ?? null, refType: "conversation", refId: String(row.conversationId) });
                  }
                }
              }
            } else if (row && (row.id || row.conversationId)) {
              // Conservative fallback when a minimal unit-test mock returns `{ id }` without `payload`
              for (const k of unresolved) stillUsed.add(k);
            }
          }
        }

        const stillUnresolved = unresolved.filter((k) => !stillUsed.has(k));
        if (stillUnresolved.length > 0) {
          const legacyConds: SQL[] = [
            ne(askConversations.turnsStorage, "table"),
            sql`${askConversations.turns}::text LIKE ANY(${patternArraySql})`,
          ];
          if (excludeId) legacyConds.push(ne(askConversations.id, excludeId));
          const matchedLegacy = (await db
            .select({ id: askConversations.id, turns: askConversations.turns })
            .from(askConversations)
            .where(and(...legacyConds))
            .limit(BATCH_LEGACY_SCAN_CAP)) as Array<{ id?: string; turns?: unknown }>;

          if (matchedLegacy.length >= BATCH_LEGACY_SCAN_CAP) {
            for (const k of stillUnresolved) stillUsed.add(k);
          } else {
            for (const row of matchedLegacy) {
              if (row && Array.isArray(row.turns)) {
                for (const hitKey of extractContentAddressedImageKeys(row.turns)) {
                  if (unresolvedSet.has(hitKey)) {
                    stillUsed.add(hitKey);
                    if (row.id) {
                      refBackfills.push({ objectKey: hitKey, ownerUserId: userId ?? null, refType: "conversation", refId: String(row.id) });
                    }
                  }
                }
              } else if (row && row.id) {
                for (const k of stillUnresolved) stillUsed.add(k);
              }
            }
          }
        }
      }

      if (refBackfills.length) {
        await recordStorageObjectRefs(db, refBackfills);
      }

      const toDelete = contentImgKeys.filter((k) => !stillUsed.has(k));
      if (toDelete.length) {
        const delResults = await Promise.allSettled(toDelete.map((imgKey) => deleteObject(settings, imgKey)));
        const deletedKeys: string[] = [];
        for (let i = 0; i < toDelete.length; i++) {
          const r = delResults[i];
          if (r && r.status === "fulfilled" && r.value) {
            removed += 1;
            deletedKeys.push(toDelete[i]!);
          }
        }
        if (deletedKeys.length) await deleteStorageObjectRefs(db, deletedKeys);
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("storage-gc.cleanupConversationMedia.L492", diagErr);
    }
  }

  return removed;
}

async function listStaleLocalUploadedFiles(rootDir: string, cutoffMs: number, maxScan: number): Promise<string[]> {
  const out: string[] = [];
  for (const prefix of ORPHAN_GC_PREFIXES) {
    if (out.length >= maxScan) break;
    const cleanPrefix = prefix.replace(/\/+$/, "");
    const prefixRoot = safeResolveUnder(rootDir, cleanPrefix);
    if (!prefixRoot) continue;
    const walk = async (dir: string, relPrefix: string): Promise<void> => {
      if (out.length >= maxScan) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (out.length >= maxScan) return;
        const full = safeResolveUnder(dir, ent.name);
        if (!full) continue;
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          await walk(full, rel);
        } else if (ent.isFile() && !ent.name.endsWith(".ctype")) {
          const st = await stat(full).catch(() => null);
          if (st && st.mtimeMs < cutoffMs) {
            out.push(`${cleanPrefix}/${rel}`);
          }
        }
      }
    };
    await walk(prefixRoot, "");
  }
  return out;
}

async function listStaleS3UploadedFiles(
  settings: Settings,
  cutoffMs: number,
  maxScan: number,
  opts?: { redis?: Redis | null; client?: S3Client | null },
): Promise<string[]> {
  const client = opts?.client ?? getS3Client(settings);
  if (!client) return [];
  const redis = opts?.redis ?? null;
  const out: string[] = [];
  const perPrefixQuota = Math.max(10, Math.ceil(maxScan / ORPHAN_GC_PREFIXES.length));

  for (const prefix of ORPHAN_GC_PREFIXES) {
    if (out.length >= maxScan) break;
    const prefixStartLen = out.length;
    const prefixCap = Math.min(maxScan, prefixStartLen + perPrefixQuota);
    const cursorKey = `${GC_CURSOR_REDIS_PREFIX}${prefix}`;
    let token: string | undefined;
    if (redis) {
      const saved = await redis.get(cursorKey).catch(() => null);
      if (saved) token = saved;
    }

    let exhaustedPrefix = false;
    let lastNextToken: string | undefined;
    for (let page = 0; page < 4 && out.length < prefixCap; page++) {
      let resp;
      try {
        resp = await client.send(
          new ListObjectsV2Command({
            Bucket: settings.s3Bucket,
            Prefix: prefix,
            MaxKeys: Math.min(200, Math.max(20, prefixCap - out.length)),
            ContinuationToken: token,
          }),
        );
      } catch (err) {
        if (token) {
          // Stale or invalid ContinuationToken: clear cursor and restart prefix once.
          token = undefined;
          if (redis) await redis.del(cursorKey).catch((diagErr) => { logServerDiagIfUnexpected("storage-gc.listStaleS3UploadedFiles.L570", diagErr); });
          continue;
        }
        logWarnThrottled("storage:s3-list-gc", "S3 ListObjectsV2 during orphan GC failed", { prefix, err: formatErr(err) });
        break;
      }
      for (const obj of resp.Contents ?? []) {
        if (!obj.Key || out.length >= prefixCap) continue;
        const modMs = obj.LastModified ? obj.LastModified.getTime() : 0;
        if (modMs > 0 && modMs < cutoffMs) {
          out.push(obj.Key);
        }
      }
      if (!resp.IsTruncated || !resp.NextContinuationToken) {
        exhaustedPrefix = true;
        lastNextToken = undefined;
        break;
      }
      token = resp.NextContinuationToken;
      lastNextToken = resp.NextContinuationToken;
    }

    if (redis) {
      if (exhaustedPrefix) {
        await redis.del(cursorKey).catch((diagErr) => { logServerDiagIfUnexpected("storage-gc.listStaleS3UploadedFiles.L594", diagErr); });
      } else if (lastNextToken) {
        await redis.set(cursorKey, lastNextToken, "EX", GC_CURSOR_TTL_SECONDS).catch((diagErr) => { logServerDiagIfUnexpected("storage-gc.listStaleS3UploadedFiles.L596", diagErr); });
      }
    }
  }
  return out;
}

function buildLegacyRefPatterns(key: string): { ownerUid: string | null; patterns: string[] } {
  const parts = key.split("/");
  if (key.startsWith("files/u/")) {
    return {
      ownerUid: parts.length >= 4 ? normalizeUuid(parts[2]) : null,
      patterns: [`%${MEDIA_FILE_PREFIX}${key}%`],
    };
  }
  if (key.startsWith("videos/u/")) {
    return {
      ownerUid: parts.length >= 4 ? normalizeUuid(parts[2]) : null,
      patterns: [`%${MEDIA_VIDEO_PREFIX}${key}%`],
    };
  }
  if (key.startsWith("images/")) {
    const ownerUid = parts.length >= 4 && parts[1] === "u" ? normalizeUuid(parts[2]) : null;
    const shortKey = key.slice("images/".length);
    return {
      ownerUid,
      patterns: [`%${MEDIA_IMAGE_PREFIX}${key}%`, `%${MEDIA_IMAGE_PREFIX}${shortKey}%`],
    };
  }
  if (key.startsWith("chat-images/")) {
    const ownerUid = parts.length >= 4 ? normalizeUuid(parts[1]) : null;
    const tail = parts.slice(2).join("/");
    return { ownerUid, patterns: tail ? [`%${tail}%`] : [] };
  }
  if (key.startsWith("chat-attachments/")) {
    const ownerUid = parts.length >= 4 ? normalizeUuid(parts[1]) : null;
    const tail = parts.slice(2).join("/").replace(/\.ref$/i, "");
    return { ownerUid, patterns: tail ? [`%${tail}%`] : [] };
  }
  return { ownerUid: null, patterns: [] };
}

export interface StorageRefsBackfillResult {
  scannedTurns: number;
  insertedRefs: number;
  batches: number;
  skipped: boolean;
}

/**
 * Idempotently backfills historical `ask_conversation_turns` media references into `storage_object_refs`
 * using `(conversation_id, turn_index)` keyset pagination so orphan GC never needs full-table LIKE scans.
 */
export async function backfillStorageObjectRefs(
  db: Db | null | undefined,
  opts?: { redis?: Redis | null; batchSize?: number; force?: boolean },
): Promise<StorageRefsBackfillResult> {
  if (!db || typeof (db as { execute?: unknown }).execute !== "function") {
    return { scannedTurns: 0, insertedRefs: 0, batches: 0, skipped: true };
  }
  const redis = opts?.redis ?? null;
  if (redis && !opts?.force) {
    const done = await redis.get(STORAGE_REFS_BACKFILLED_KEY).catch(() => null);
    if (done) {
      return { scannedTurns: 0, insertedRefs: 0, batches: 0, skipped: true };
    }
  }
  const batchSize = Math.max(1, Math.min(2000, Math.floor(opts?.batchSize ?? 500)));
  let lastConvId: string | null = null;
  let lastTurnIndex = -1;
  let scannedTurns = 0;
  let insertedRefs = 0;
  let batches = 0;

  try {
    while (true) {
      const rows = (await db.execute(
        lastConvId === null
          ? sql`
              SELECT t.conversation_id::text AS conversation_id, t.turn_index, t.payload, c.user_id::text AS user_id
              FROM ask_conversation_turns t
              LEFT JOIN ask_conversations c ON c.id = t.conversation_id
              ORDER BY t.conversation_id ASC, t.turn_index ASC
              LIMIT ${batchSize}
            `
          : sql`
              SELECT t.conversation_id::text AS conversation_id, t.turn_index, t.payload, c.user_id::text AS user_id
              FROM ask_conversation_turns t
              LEFT JOIN ask_conversations c ON c.id = t.conversation_id
              WHERE (t.conversation_id, t.turn_index) > (${lastConvId}::uuid, ${lastTurnIndex})
              ORDER BY t.conversation_id ASC, t.turn_index ASC
              LIMIT ${batchSize}
            `,
      )) as unknown as Array<{
        conversation_id?: string | null;
        turn_index?: number | string | null;
        payload?: unknown;
        user_id?: string | null;
      }>;

      if (!Array.isArray(rows) || !rows.length) break;
      batches += 1;
      scannedTurns += rows.length;

      const batchDedup = new Map<string, { objectKey: string; ownerUserId: string | null; refType: string; refId: string }>();
      for (const r of rows) {
        const convId = typeof r?.conversation_id === "string" ? r.conversation_id : "";
        if (!convId) continue;
        const uid = normalizeUuid(r?.user_id ?? null);
        const keys = extractStorageKeysFromValue(r?.payload, uid);
        for (const objectKey of keys) {
          if (batchDedup.has(objectKey)) continue;
          const inferredOwner = uid ?? buildLegacyRefPatterns(objectKey).ownerUid;
          batchDedup.set(objectKey, {
            objectKey,
            ownerUserId: inferredOwner,
            refType: "conversation",
            refId: convId.slice(0, 128),
          });
        }
      }

      if (batchDedup.size) {
        const toInsert = [...batchDedup.values()];
        for (let i = 0; i < toInsert.length; i += 500) {
          const chunk = toInsert.slice(i, i + 500);
          await db
            .insert(storageObjectRefs)
            .values(chunk)
            .onConflictDoNothing({ target: storageObjectRefs.objectKey });
          insertedRefs += chunk.length;
        }
      }

      const tail = rows[rows.length - 1];
      const nextConvId = typeof tail?.conversation_id === "string" ? tail.conversation_id : null;
      const nextTurnIndex = Number(tail?.turn_index ?? -1);
      if (!nextConvId || !Number.isFinite(nextTurnIndex)) break;
      if (nextConvId === lastConvId && nextTurnIndex === lastTurnIndex) break;
      lastConvId = nextConvId;
      lastTurnIndex = nextTurnIndex;
      if (rows.length < batchSize) break;
    }

    if (redis) {
      await redis.set(STORAGE_REFS_BACKFILLED_KEY, "1").catch((diagErr) => { logServerDiagIfUnexpected("storage-gc.backfillStorageObjectRefs.L741", diagErr); });
    }
    return { scannedTurns, insertedRefs, batches, skipped: false };
  } catch (err) {
    logWarnThrottled("storage:backfill-refs", "storage_object_refs backfill failed", {
      scannedTurns,
      insertedRefs,
      err: formatErr(err),
    });
    return { scannedTurns, insertedRefs, batches, skipped: false };
  }
}

/**
 * Bounded, cursor-resumable GC for orphan uploaded media across `files/u/`, `images/`, `videos/u/`,
 * `chat-images/`, and `chat-attachments/` older than `maxAgeMs`.
 * Checks `storage_object_refs` via O(1) primary-key lookup first, falling back to a rate-bounded
 * legacy `ask_conversation_turns` + `ask_conversations.turns` scan (and auto-backfilling `storage_object_refs`).
 */
export async function cleanupOrphanUploadedFiles(
  db: Db,
  settings: Settings,
  maxAgeMs = 24 * 3600_000,
  maxScan = 200,
  opts?: { redis?: Redis | null; client?: S3Client | null; legacyFallbackBudget?: number; skipBackfill?: boolean },
): Promise<{ scanned: number; deleted: number; skippedByRefTable: number; legacyChecked: number }> {
  if (!opts?.skipBackfill) {
    await backfillStorageObjectRefs(db, { redis: opts?.redis }).catch((diagErr) => { logServerDiagIfUnexpected("storage-gc.cleanupOrphanUploadedFiles.L768", diagErr); });
  }
  const cutoffMs = Date.now() - maxAgeMs;
  const candidates =
    settings.storageDir && !opts?.client
      ? await listStaleLocalUploadedFiles(settings.storageDir, cutoffMs, maxScan)
      : await listStaleS3UploadedFiles(settings, cutoffMs, maxScan, { redis: opts?.redis, client: opts?.client });

  if (!candidates.length) {
    return { scanned: 0, deleted: 0, skippedByRefTable: 0, legacyChecked: 0 };
  }

  // O(1) batch PK lookup against `storage_object_refs`
  const knownRefs = new Set<string>();
  try {
    const rows = await db
      .select({ objectKey: storageObjectRefs.objectKey })
      .from(storageObjectRefs)
      .where(inArray(storageObjectRefs.objectKey, candidates))
      .limit(candidates.length);
    for (const row of rows) {
      if (typeof row?.objectKey === "string") knownRefs.add(row.objectKey);
    }
  } catch (err) {
    logWarnThrottled("storage:gc-ref-lookup", "storage_object_refs lookup failed; using bounded legacy check", {
      err: formatErr(err),
    });
  }

  const fallbackBudget = opts?.legacyFallbackBudget ?? LEGACY_LIKE_FALLBACK_BUDGET;
  let deleted = 0;
  let skippedByRefTable = 0;
  let legacyChecked = 0;

  for (const key of candidates) {
    if (knownRefs.has(key)) {
      skippedByRefTable += 1;
      continue;
    }
    if (legacyChecked >= fallbackBudget) break;
    legacyChecked += 1;

    try {
      const { ownerUid, patterns } = buildLegacyRefPatterns(key);
      if (!patterns.length) continue;
      const refConvId = await findConversationReferencingPatterns(db, {
        patterns,
        ownerUserId: ownerUid,
        conversationId: extractChatScopedConversationId(key),
        useMediaPartialIndex: isPartialMediaIndexCoveredKey(key),
      });
      if (refConvId) {
        // Backfill storage_object_refs so future runs skip the expensive LIKE scan.
        await recordStorageObjectRefs(db, [
          { objectKey: key, ownerUserId: ownerUid, refType: "conversation", refId: refConvId },
        ]);
      } else if (await deleteObject(settings, key, { client: opts?.client })) {
        deleted += 1;
      }
    } catch (err) {
      logWarnThrottled("storage:gc-item", "orphan GC DB check failed; preserving object", { key, err: formatErr(err) });
      /* never delete when DB verification fails */
    }
  }
  return { scanned: candidates.length, deleted, skippedByRefTable, legacyChecked };
}
