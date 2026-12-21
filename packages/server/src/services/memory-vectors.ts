// Vector embeddings & cosine nearest-neighbor search for UserMemory (server/server/services/memory_vectors.py).
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { userMemories, users } from "../db/pulled/schema";
import { callEmbeddingServer, resolveUserEmbeddingSettings, toVectorLiteral } from "./embedding";

export type UserMemoryRow = typeof userMemories.$inferSelect;

export const EMBED_CHARS = 800;
export const EMBED_BATCH = 32;
export const BACKFILL_LIMIT = 400;
export const NEIGHBOR_MIN_SIM = 0.8;
export const NEIGHBORS = 5;

export function memoryText(mem: { content?: string | null }): string {
  return (mem.content || "").slice(0, EMBED_CHARS);
}

export async function embedMemories(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  memories: UserMemoryRow[],
  timeoutSec = 60,
): Promise<number> {
  const todo = memories.filter((m) => m.embedding == null && (m.content || "").trim().length > 0);
  let done = 0;
  for (let start = 0; start < todo.length; start += EMBED_BATCH) {
    const part = todo.slice(start, start + EMBED_BATCH);
    const vectors = await callEmbeddingServer(settings, redis, part.map(memoryText), timeoutSec);
    if (!vectors || vectors.length !== part.length) break;
    const tuples: SQL[] = [];
    const byId = new Map<string, { mem: UserMemoryRow; vec: number[] }>();
    for (let i = 0; i < part.length; i++) {
      const mem = part[i]!;
      const vec = vectors[i];
      if (!vec?.length) continue;
      const lit = toVectorLiteral(vec);
      tuples.push(sql`(${mem.id}::uuid, ${mem.content}, ${lit}::vector)`);
      byId.set(mem.id, { mem, vec });
    }
    if (!tuples.length) continue;
    const updated = (await db.execute(sql`
      UPDATE user_memories AS m
      SET embedding = v.emb, updated_at = m.updated_at
      FROM (VALUES ${sql.join(tuples, sql`, `)}) AS v(id, content, emb)
      WHERE m.id = v.id AND m.content = v.content
      RETURNING m.id
    `)) as unknown as { id: string }[];
    for (const row of updated) {
      const entry = byId.get(String(row.id));
      if (entry) {
        (entry.mem as { embedding: number[] | null }).embedding = entry.vec;
        done++;
      }
    }
  }
  return done;
}

export async function backfillMemoryVectors(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  limit = BACKFILL_LIMIT,
): Promise<{ missing: number; embedded: number }> {
  const missing = await db
    .select()
    .from(userMemories)
    .where(and(eq(userMemories.status, "active"), eq(userMemories.isFolder, false), isNull(userMemories.embedding)))
    .orderBy(desc(userMemories.updatedAt))
    .limit(limit);
  if (!missing.length) return { missing: 0, embedded: 0 };

  const byUser = new Map<string, UserMemoryRow[]>();
  for (const row of missing) {
    const list = byUser.get(row.userId) ?? [];
    list.push(row);
    byUser.set(row.userId, list);
  }
  const userIds = [...byUser.keys()];
  const userRows = await db
    .select({ id: users.id, llmSettings: users.llmSettings })
    .from(users)
    .where(inArray(users.id, userIds));
  const userMap = new Map(userRows.map((u) => [u.id, u]));

  let embedded = 0;
  for (const [uid, rows] of byUser.entries()) {
    const effSettings = resolveUserEmbeddingSettings(settings, userMap.get(uid));
    embedded += await embedMemories(db, effSettings, redis, rows);
  }
  return { missing: missing.length, embedded };
}

export async function nearestMemories(
  db: Db,
  userId: string,
  vector: number[],
  opts: { categories?: readonly string[] | null; exclude?: readonly string[]; limit?: number; minSim?: number } = {},
): Promise<UserMemoryRow[]> {
  const limit = opts.limit ?? NEIGHBORS;
  const minSim = opts.minSim ?? NEIGHBOR_MIN_SIM;
  const lit = toVectorLiteral(vector);
  const distExpr = sql`(${userMemories.embedding} <=> ${lit}::vector)`;
  const conds = [
    eq(userMemories.userId, userId),
    eq(userMemories.status, "active"),
    eq(userMemories.isFolder, false),
    isNotNull(userMemories.embedding),
    sql`${distExpr} <= ${1 - minSim}`,
  ];
  if (opts.categories?.length) conds.push(inArray(userMemories.category, [...opts.categories]));
  if (opts.exclude?.length) conds.push(notInArray(userMemories.id, [...opts.exclude]));
  return db
    .select()
    .from(userMemories)
    .where(and(...conds))
    .orderBy(distExpr)
    .limit(limit);
}
