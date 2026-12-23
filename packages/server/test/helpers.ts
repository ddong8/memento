// A real Postgres for route tests (MEMENTO_TEST_DATABASE_URL, e.g. the CI service), rebuilt from db/schema.sql:
// the schema the Python migrations make, dumped with pg_dump. Without the variable these tests are skipped.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests, clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { hashPassword } from "../src/auth/password";
import { l1ClearForTests } from "../src/cache";
import { loadSettings } from "../src/config";
import { createDb } from "../src/db/client";
import { users } from "../src/db/pulled/schema";
import { resetAskTurnsBackfillCache } from "../src/services/ask-store";
import { resetStagingHintForTests } from "../src/services/content-staging";
import { resetDocVersionThrottleForTests } from "../src/services/ingest-service";
import { resetLegacyTurnsCacheForTests } from "../src/services/media-ref-lookup";

export const TEST_DB = process.env.MEMENTO_TEST_DATABASE_URL?.replace(/^postgresql\+asyncpg:/, "postgres:");

const PASS_HASH_ENV = "__MEMENTO_TEST_DEFAULT_PW_HASH";
let cachedDefaultPasswordHash: Promise<string> | null = null;

function getDefaultPasswordHash(): Promise<string> {
  const fromEnv = process.env[PASS_HASH_ENV];
  if (fromEnv) return Promise.resolve(fromEnv);
  if (!cachedDefaultPasswordHash) {
    cachedDefaultPasswordHash = hashPassword("pass-123456").then((h) => {
      process.env[PASS_HASH_ENV] = h;
      return h;
    });
  }
  return cachedDefaultPasswordHash;
}

// pg_dump 16.10+ wraps the dump in psql-only \restrict / \unrestrict lines: not SQL
const RAW_SCHEMA_SQL = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replace(/^\\.*$/gm, "");
const SCHEMA_TAG = `memento_test_schema:${createHash("sha1").update(RAW_SCHEMA_SQL, "utf8").digest("hex").slice(0, 16)}`;

let cachedTruncateSql: string | null =
  process.env.__MEMENTO_TEST_SCHEMA_TAG === SCHEMA_TAG && process.env.__MEMENTO_TEST_TRUNCATE_SQL
    ? process.env.__MEMENTO_TEST_TRUNCATE_SQL
    : null;

async function resetTestSchema(sql: ReturnType<typeof createDb>["sql"]): Promise<void> {
  // Fast path: when schema.sql was already bootstrapped on this database with matching content hash,
  // TRUNCATE all public tables RESTART IDENTITY CASCADE (~5-15ms) instead of DROP SCHEMA CASCADE + 78KB DDL (~500ms).
  if (cachedTruncateSql) {
    try {
      await sql.unsafe(cachedTruncateSql);
      await sql.unsafe("SET search_path TO public");
      return;
    } catch {
      cachedTruncateSql = null;
    }
  }

  const [meta] = await sql<{ tag: string | null }[]>`
    SELECT obj_description('public'::regnamespace, 'pg_namespace') AS tag
  `;
  if (meta?.tag === SCHEMA_TAG) {
    const tbls = await sql<{ tbl: string }[]>`
      SELECT quote_ident(tablename) AS tbl
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `;
    if (tbls.length > 0) {
      cachedTruncateSql = `TRUNCATE TABLE ${tbls.map((t) => `public.${t.tbl}`).join(", ")} RESTART IDENTITY CASCADE`;
      process.env.__MEMENTO_TEST_TRUNCATE_SQL = cachedTruncateSql;
      process.env.__MEMENTO_TEST_SCHEMA_TAG = SCHEMA_TAG;
      try {
        await sql.unsafe(cachedTruncateSql);
        await sql.unsafe("SET search_path TO public");
        return;
      } catch {
        // Schema altered or table list stale: fall through to clean rebuild
        cachedTruncateSql = null;
      }
    }
  }

  cachedTruncateSql = null;
  await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await sql.unsafe(RAW_SCHEMA_SQL);
  await sql.unsafe("SET search_path TO public");
  await sql.unsafe(`COMMENT ON SCHEMA public IS '${SCHEMA_TAG}'`);
}

export async function setupApp(env: Record<string, string> = {}) {
  l1ClearForTests();
  clearTokenVersionCacheForTests();
  clearAuthUserCacheForTests();
  resetStagingHintForTests();
  resetDocVersionThrottleForTests();
  resetLegacyTurnsCacheForTests();
  resetAskTurnsBackfillCache();
  const settings = loadSettings({ MEMENTO_SECRET_KEY: "route-test-secret", MEMENTO_COLLECTOR_TOKEN: "legacy-global-token", MEMENTO_DEBUG: "1", ...env });
  const { sql, db } = createDb(TEST_DB!, 4);
  await resetTestSchema(sql);
  const app = createApp({ settings, db, redis: () => null });
  return { app, sql, db, settings };
}

export async function addUser(db: ReturnType<typeof createDb>["db"], over: Partial<typeof users.$inferInsert> = {}) {
  const hashedPassword = over.hashedPassword !== undefined ? over.hashedPassword : await getDefaultPasswordHash();
  const [u] = await db
    .insert(users)
    .values({
      id: crypto.randomUUID(),
      email: `u${Math.random().toString(36).slice(2, 8)}@example.com`,
      hashedPassword,
      role: "viewer",
      status: "active",
      collectorToken: crypto.randomUUID().replaceAll("-", ""),
      ...over,
    })
    .returning();
  return u!;
}

export const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
