// Vitest globalSetup: pre-computes the shared bcrypt test password hash ONCE in the main process
// and bootstraps the Postgres schema ONCE when MEMENTO_TEST_DATABASE_URL is set so forked test
// workers inherit both via env and reset via fast TRUNCATE (~5-15ms) instead of repeating bcrypt
// cost=12 hashing (162x) and 78KB DDL schema rebuilds (79x).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { hashPassword } from "../src/auth/password";
import { createDb } from "../src/db/client";

export default async function globalSetup(): Promise<void> {
  if (!process.env.__MEMENTO_TEST_DEFAULT_PW_HASH) {
    process.env.__MEMENTO_TEST_DEFAULT_PW_HASH = await hashPassword("pass-123456");
  }

  const testDb = process.env.MEMENTO_TEST_DATABASE_URL?.replace(/^postgresql\+asyncpg:/, "postgres:");
  if (!testDb) return;

  const rawSchemaSql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replace(/^\\.*$/gm, "");
  const schemaTag = `memento_test_schema:${createHash("sha1").update(rawSchemaSql, "utf8").digest("hex").slice(0, 16)}`;

  const { sql } = createDb(testDb, 2);
  try {
    const [meta] = await sql<{ tag: string | null }[]>`
      SELECT obj_description('public'::regnamespace, 'pg_namespace') AS tag
    `;
    if (meta?.tag !== schemaTag) {
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      await sql.unsafe(rawSchemaSql);
      await sql.unsafe("SET search_path TO public");
      await sql.unsafe(`COMMENT ON SCHEMA public IS '${schemaTag}'`);
    }
    const tbls = await sql<{ tbl: string }[]>`
      SELECT quote_ident(tablename) AS tbl
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename
    `;
    if (tbls.length > 0) {
      process.env.__MEMENTO_TEST_TRUNCATE_SQL = `TRUNCATE TABLE ${tbls.map((t) => `public.${t.tbl}`).join(", ")} RESTART IDENTITY CASCADE`;
      process.env.__MEMENTO_TEST_SCHEMA_TAG = schemaTag;
    }
  } finally {
    await sql.end();
  }
}
