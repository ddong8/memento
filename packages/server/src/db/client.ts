// One postgres.js pool per process, wrapped by Drizzle with the pulled table definitions.
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { loadSettings } from "../config";
import * as schema from "./pulled/schema";

export type Db = ReturnType<typeof createDb>["db"];

export interface DbPoolTimeouts {
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}

export function buildDbConnectionParams(opts?: DbPoolTimeouts): Record<string, string> {
  const s = loadSettings();
  const statementTimeoutMs = opts?.statementTimeoutMs ?? s.dbStatementTimeoutMs;
  const idleTxTimeoutMs = opts?.idleInTransactionTimeoutMs ?? s.dbIdleTxTimeoutMs;
  return {
    TimeZone: "UTC",
    statement_timeout: String(Math.max(0, Math.floor(statementTimeoutMs))),
    idle_in_transaction_session_timeout: String(Math.max(0, Math.floor(idleTxTimeoutMs))),
  };
}

export function createDb(url: string, max = loadSettings().dbPoolSize, timeouts?: DbPoolTimeouts) {
  const sql = postgres(url, {
    max,
    // Long-running answers stream for minutes; never hold a transaction open while they do (Python's _signed_in)
    idle_timeout: 30,
    connect_timeout: 10,
    prepare: true,
    onnotice: () => {},
    // timestamptz comes back as UTC text, turned into Python's isoformat by pytime.ts;
    // enforce statement & idle-in-transaction timeouts so runaway queries/locks cannot starve the pool.
    connection: buildDbConnectionParams(timeouts),
  });
  return { sql, db: drizzle(sql, { schema }) };
}

function stripLoneSurrogates(s: string): string {
  const wf = s as string & { isWellFormed?: () => boolean; toWellFormed?: () => string };
  if (typeof wf.isWellFormed === "function" && typeof wf.toWellFormed === "function") {
    return wf.isWellFormed() ? s : wf.toWellFormed();
  }
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i]! + s[i + 1]!;
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += s[i]!;
    }
  }
  return out;
}

/** Postgres rejects NUL and lone UTF-16 surrogates in text/jsonb: sanitize anything written. */
export function withoutNul<T>(value: T): T {
  if (typeof value === "string") {
    const noNul = value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
    return stripLoneSurrogates(noNul) as T;
  }
  if (Array.isArray(value)) return value.map(withoutNul) as T;
  // Plain objects and arrays only: SQL expressions, dates and buffers pass through untouched
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)])) as T;
  }
  return value;
}
