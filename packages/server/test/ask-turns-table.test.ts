import { readFileSync } from "node:fs";

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  CURRENT_SCHEMA_VERSION,
  IDEMPOTENT_ALTERS,
  IDEMPOTENT_INDEXES,
  IDEMPOTENT_TABLES,
} from "../src/db/migrate";
import { askConversations, askConversationTurns } from "../src/db/pulled/schema";
import {
  appendConversationTurns,
  backfillAskConversationTurns,
  ensureTurnsInTableTx,
  fetchAskUserTurnsSince,
  loadAllUserConversationTurns,
  loadConversationTurns,
  replaceConversationTurnsTx,
  sliceTurns,
  tailTurns,
  truncateConversationTurnsTx,
  turnCount,
  TURNS_STORAGE_JSONB,
  TURNS_STORAGE_TABLE,
} from "../src/services/ask-store";
import { buildExport } from "../src/services/export";
import { runImport } from "../src/services/import";
import { SCHEDULED_JOBS } from "../src/services/scheduler";
import { cleanupConversationMedia, cleanupOrphanUploadedFiles, storeImageB64 } from "../src/services/storage";
import { addUser, setupApp, TEST_DB } from "./helpers";

interface FakeConvRow {
  id: string;
  userId: string | null;
  title: string;
  turns: Record<string, unknown>[];
  turnsStorage: string;
  messageCount: number;
  deviceId: string | null;
  cwd: string | null;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface FakeTurnRow {
  conversationId: string;
  turnIndex: number;
  role: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** Extract bound primitive values & SQL text fragments from a Drizzle SQL AST node. */
function flattenSql(node: unknown, seen = new Set<unknown>()): { text: string; params: unknown[] } {
  const texts: string[] = [];
  const params: unknown[] = [];
  const walk = (x: unknown) => {
    if (x === null || x === undefined) return;
    // Raw interpolated values inside Drizzle `sql` template queryChunks are primitives (not StringChunk objects).
    if (typeof x === "string" || typeof x === "number" || typeof x === "boolean") {
      params.push(x);
      return;
    }
    if (typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) {
      for (const item of x) walk(item);
      return;
    }
    const rec = x as Record<string, unknown>;
    // Drizzle StringChunk: { value: string[] }
    if (Array.isArray(rec.value) && rec.value.every((v) => typeof v === "string")) {
      texts.push((rec.value as string[]).join(""));
      return;
    }
    // Drizzle Param: { value: unknown, encoder: ... }
    if ("value" in rec && "encoder" in rec) {
      params.push(rec.value);
      return;
    }
    // Drizzle Column: { name: string, table: ... }
    if (typeof rec.name === "string" && "table" in rec) {
      texts.push(rec.name);
      return;
    }
    if ("queryChunks" in rec) {
      walk(rec.queryChunks);
    }
  };
  walk(node);
  return { text: texts.join(" "), params };
}

/**
 * Behavioral in-memory Drizzle DB for `ask_conversations` + `ask_conversation_turns`.
 * Tracks every SQL operation so tests can assert zero TOAST reads on table-backed rows,
 * batch insert chunking (<=500 rows), targeted boundary updates, and exact transactional semantics.
 */
function createInMemoryTurnsDb(seedConvs: FakeConvRow[], seedTurns: FakeTurnRow[] = []) {
  const convMap = new Map<string, FakeConvRow>(seedConvs.map((c) => [c.id, structuredClone(c)]));
  const turnsMap = new Map<string, Map<number, FakeTurnRow>>();
  for (const t of seedTurns) {
    const m = turnsMap.get(t.conversationId) ?? new Map<number, FakeTurnRow>();
    m.set(t.turnIndex, structuredClone(t));
    turnsMap.set(t.conversationId, m);
  }

  const stats = {
    legacyTurnsColumnReads: 0,
    legacyExecuteReads: 0,
    tableTurnReads: 0,
    insertBatches: [] as number[],
    singleRowTurnUpdates: [] as number[],
    txCount: 0,
  };

  const getConvTurns = (convId: string): FakeTurnRow[] => {
    const m = turnsMap.get(convId);
    if (!m) return [];
    return [...m.values()].sort((a, b) => a.turnIndex - b.turnIndex);
  };

  const evalSelect = (
    cols: Record<string, unknown> | undefined,
    table: unknown,
    whereNode: unknown,
    orderNodes: unknown[],
    limitVal: number | null,
  ): unknown[] => {
    const whereInfo = flattenSql(whereNode);
    const colKeys = cols ? Object.keys(cols) : [];

    if (table === askConversations) {
      if (!cols || colKeys.includes("turns")) {
        stats.legacyTurnsColumnReads++;
      }
      let rows = [...convMap.values()];

      // Filter by id / userId / turns_storage <> 'table'
      if (whereInfo.text.includes("turns_storage") && whereInfo.text.includes("<>")) {
        const excluded = String(whereInfo.params[0] ?? TURNS_STORAGE_TABLE);
        rows = rows.filter((r) => r.turnsStorage !== excluded);
      } else if (whereInfo.text.includes("user_id") && whereInfo.params.length >= 1) {
        const uid = String(whereInfo.params[0]);
        rows = rows.filter((r) => r.userId === uid);
      } else if (whereInfo.text.includes("id") && whereInfo.params.length >= 1) {
        const ids = new Set(whereInfo.params.map(String));
        rows = rows.filter((r) => ids.has(r.id));
      }

      // Order by updated_at DESC
      const ordText = orderNodes.map((n) => flattenSql(n).text).join(" ");
      if (ordText.includes("updated_at") && ordText.toLowerCase().includes("desc")) {
        rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      }

      if (limitVal !== null) rows = rows.slice(0, limitVal);

      // Aggregate count(*) or jsonb_array_length
      if (colKeys.length === 1 && colKeys[0] === "n") {
        const exprText = flattenSql(cols!.n).text;
        if (exprText.includes("jsonb_array_length")) {
          stats.legacyTurnsColumnReads++;
          return rows.length ? [{ n: rows[0]!.turns.length }] : [];
        }
        return [{ n: rows.length }];
      }

      return rows.map((r) => {
        if (!cols) return structuredClone(r);
        const out: Record<string, unknown> = {};
        for (const k of colKeys) {
          out[k] = structuredClone((r as unknown as Record<string, unknown>)[k]);
        }
        return out;
      });
    }

    if (table === askConversationTurns) {
      stats.tableTurnReads++;
      let rows: FakeTurnRow[] = [];
      for (const m of turnsMap.values()) rows.push(...m.values());

      // Extract conversation_id(s) and optional turn_index range bounds
      const uuidParams = whereInfo.params.filter((p): p is string => typeof p === "string");
      const numParams = whereInfo.params.filter((p): p is number => typeof p === "number");
      if (uuidParams.length) {
        const cidSet = new Set(uuidParams);
        rows = rows.filter((r) => cidSet.has(r.conversationId));
      }
      if (whereInfo.text.includes(">=") && whereInfo.text.includes("<") && numParams.length >= 2) {
        const lo = numParams[0]!;
        const hi = numParams[1]!;
        rows = rows.filter((r) => r.turnIndex >= lo && r.turnIndex < hi);
      } else if (whereInfo.text.includes(">=") && numParams.length >= 1) {
        const lo = numParams[0]!;
        rows = rows.filter((r) => r.turnIndex >= lo);
      } else if (whereInfo.text.includes("turn_index") && numParams.length >= 1) {
        rows = rows.filter((r) => r.turnIndex === numParams[0]);
      }

      // Aggregates: { n } or { cnt, maxIdx }
      if (colKeys.length === 1 && colKeys[0] === "n") {
        return [{ n: rows.length }];
      }
      if (colKeys.includes("cnt") && colKeys.includes("maxIdx")) {
        const maxIdx = rows.reduce((acc, r) => Math.max(acc, r.turnIndex), -1);
        return [{ cnt: rows.length, maxIdx }];
      }

      const ordText = orderNodes.map((n) => flattenSql(n).text).join(" ");
      if (ordText.toLowerCase().includes("desc")) {
        rows.sort((a, b) => b.turnIndex - a.turnIndex);
      } else {
        rows.sort((a, b) => a.conversationId.localeCompare(b.conversationId) || a.turnIndex - b.turnIndex);
      }
      if (limitVal !== null) rows = rows.slice(0, limitVal);

      return rows.map((r) => {
        if (!cols) return structuredClone(r);
        const out: Record<string, unknown> = {};
        for (const k of colKeys) {
          out[k] = structuredClone((r as unknown as Record<string, unknown>)[k]);
        }
        return out;
      });
    }

    return [];
  };

  const mockDb = {
    select(cols?: Record<string, unknown>) {
      let table: unknown;
      let whereNode: unknown;
      let orderNodes: unknown[] = [];
      let limitVal: number | null = null;
      const run = () => Promise.resolve(evalSelect(cols, table, whereNode, orderNodes, limitVal));
      const chain: Record<string, unknown> = {
        from(t: unknown) {
          table = t;
          return chain;
        },
        where(w: unknown) {
          whereNode = w;
          return chain;
        },
        orderBy(...o: unknown[]) {
          orderNodes = o;
          return chain;
        },
        limit(n: number) {
          limitVal = n;
          return chain;
        },
        for() {
          return chain;
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return run().then(onFulfilled, onRejected);
        },
        catch(onRejected: (e: unknown) => unknown) {
          return run().catch(onRejected);
        },
      };
      return chain;
    },

    insert(table: unknown) {
      return {
        values(rawVals: unknown) {
          const list = (Array.isArray(rawVals) ? rawVals : [rawVals]) as Record<string, unknown>[];
          const apply = (mode: "insert" | "ignore" | "upsert") => {
            if (table === askConversationTurns) {
              stats.insertBatches.push(list.length);
              for (const item of list) {
                const cid = String(item.conversationId);
                const idx = Number(item.turnIndex);
                const m = turnsMap.get(cid) ?? new Map<number, FakeTurnRow>();
                turnsMap.set(cid, m);
                if (mode === "ignore" && m.has(idx)) continue;
                m.set(idx, {
                  conversationId: cid,
                  turnIndex: idx,
                  role: String(item.role ?? ""),
                  payload: structuredClone((item.payload ?? {}) as Record<string, unknown>),
                  createdAt: String(item.createdAt ?? new Date().toISOString()),
                });
              }
            }
            return Promise.resolve([]);
          };
          let applied = false;
          const runOnce = (mode: "insert" | "ignore" | "upsert") => {
            if (applied) return Promise.resolve([]);
            applied = true;
            return apply(mode);
          };
          return {
            onConflictDoNothing() {
              return runOnce("ignore");
            },
            onConflictDoUpdate() {
              return runOnce("upsert");
            },
            then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
              return runOnce("insert").then(onFulfilled, onRejected);
            },
          };
        },
      };
    },

    update(table: unknown) {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where(whereNode: unknown) {
              const info = flattenSql(whereNode);
              if (table === askConversations) {
                const cid = String(info.params[0] ?? "");
                const row = convMap.get(cid);
                if (row) {
                  Object.assign(row, structuredClone(patch));
                }
              } else if (table === askConversationTurns) {
                const cid = String(info.params.find((p) => typeof p === "string") ?? "");
                const idx = Number(info.params.find((p) => typeof p === "number") ?? -1);
                const row = turnsMap.get(cid)?.get(idx);
                if (row && patch.payload) {
                  row.payload = structuredClone(patch.payload as Record<string, unknown>);
                  stats.singleRowTurnUpdates.push(idx);
                }
              }
              return Promise.resolve([]);
            },
          };
        },
      };
    },

    delete(table: unknown) {
      return {
        where(whereNode: unknown) {
          const info = flattenSql(whereNode);
          if (table === askConversationTurns) {
            const cid = String(info.params.find((p) => typeof p === "string") ?? "");
            const cutoff = Number(info.params.find((p) => typeof p === "number") ?? 0);
            const m = turnsMap.get(cid);
            if (m) {
              for (const idx of [...m.keys()]) {
                if (idx >= cutoff) m.delete(idx);
              }
            }
          }
          return Promise.resolve([]);
        },
      };
    },

    execute(sqlNode: unknown) {
      const info = flattenSql(sqlNode);
      if (/SAVEPOINT/i.test(info.text)) {
        return Promise.resolve([]);
      }
      if (info.text.includes("jsonb_path_query_array")) {
        stats.legacyExecuteReads++;
        if (info.text.includes("last - $n + 1")) {
          const limit = Number(info.params[0] ?? 0);
          const cid = String(info.params[1] ?? "");
          const conv = convMap.get(cid);
          if (!conv) return Promise.resolve([]);
          return Promise.resolve([{ turns: structuredClone(conv.turns.slice(-limit)) }]);
        }
        const s = Number(info.params[0] ?? 0);
        const e = Number(info.params[1] ?? -1);
        const cid = String(info.params[2] ?? "");
        const conv = convMap.get(cid);
        if (!conv) return Promise.resolve([]);
        return Promise.resolve([{ turns: structuredClone(conv.turns.slice(s, e + 1)) }]);
      }
      return Promise.resolve([]);
    },

    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      stats.txCount++;
      return fn(mockDb);
    },
  };

  return { db: mockDb as unknown as Db, convMap, turnsMap, getConvTurns, stats };
}

function makeConv(id: string, overrides: Partial<FakeConvRow> = {}): FakeConvRow {
  const now = new Date("2026-12-12T10:00:00.000Z").toISOString();
  return {
    id,
    userId: "11111111-1111-4111-8111-111111111111",
    title: "测试对话",
    turns: [],
    turnsStorage: TURNS_STORAGE_JSONB,
    messageCount: 0,
    deviceId: null,
    cwd: null,
    config: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Wave 2 ask_conversation_turns split-table schema & migration contracts", () => {
  it("bumps CURRENT_SCHEMA_VERSION and defines idempotent DDL without touching legacy ask_conversations.turns data", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261223_018_token_usage_events_and_daily_filters");

    const tableDdl = IDEMPOTENT_TABLES.join("\n");
    expect(tableDdl).toContain("CREATE TABLE IF NOT EXISTS ask_conversation_turns");
    expect(tableDdl).toContain("REFERENCES ask_conversations(id) ON DELETE CASCADE");
    expect(tableDdl).toContain("PRIMARY KEY (conversation_id, turn_index)");

    const alterDdl = IDEMPOTENT_ALTERS.join("\n");
    expect(alterDdl).toContain("ALTER TABLE ask_conversations ADD COLUMN IF NOT EXISTS turns_storage VARCHAR(16) NOT NULL DEFAULT 'jsonb'");
    expect(alterDdl).toContain("ALTER TABLE ask_conversation_turns SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)");
    // Zero-downtime rolling-update invariant: migration DDL must NEVER clear or drop legacy ask_conversations.turns!
    expect(alterDdl).not.toMatch(/UPDATE\s+ask_conversations|DROP\s+COLUMN\s+turns/i);

    const idxDdl = IDEMPOTENT_INDEXES.join("\n");
    expect(idxDdl).toContain("idx_ask_conv_turns_storage_legacy ON ask_conversations (updated_at DESC) WHERE turns_storage <> 'table'");
  });

  it("includes ask_conversation_turns, turns_storage, PK, FK and partial legacy index in db/schema.sql", () => {
    const schemaSql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toContain("turns_storage character varying(16) DEFAULT 'jsonb'::character varying NOT NULL");
    expect(schemaSql).toContain("CREATE TABLE public.ask_conversation_turns");
    expect(schemaSql).toContain("ADD CONSTRAINT ask_conversation_turns_pkey PRIMARY KEY (conversation_id, turn_index)");
    expect(schemaSql).toContain("ADD CONSTRAINT ask_conversation_turns_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.ask_conversations(id) ON DELETE CASCADE");
    expect(schemaSql).toContain("CREATE INDEX idx_ask_conv_turns_storage_legacy ON public.ask_conversations");
  });

  it("registers the lightweight ask-turns-backfill scheduled job", () => {
    const job = SCHEDULED_JOBS.find((j) => j.name === "ask-turns-backfill");
    expect(job).toBeDefined();
    expect(job!.cron).toBe("*/5 * * * *");
    expect(SCHEDULED_JOBS.length).toBe(27);
  });
});

describe("Wave 2 ask_conversation_turns storage helpers (in-memory behavioral DB)", () => {
  it("reads from ask_conversation_turns when turns_storage='table' (zero TOAST) and falls back cleanly when 'jsonb'", async () => {
    const tableConvId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const legacyConvId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const legacyTurns = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `legacy-${i}`,
    }));
    const tableTurnRows: FakeTurnRow[] = Array.from({ length: 10 }, (_, i) => ({
      conversationId: tableConvId,
      turnIndex: i,
      role: i % 2 === 0 ? "user" : "assistant",
      payload: { role: i % 2 === 0 ? "user" : "assistant", content: `table-${i}` },
      createdAt: "2026-12-12T10:00:00.000Z",
    }));

    const { db, stats } = createInMemoryTurnsDb(
      [
        makeConv(tableConvId, { turnsStorage: TURNS_STORAGE_TABLE, turns: [], messageCount: 10 }),
        makeConv(legacyConvId, { turnsStorage: TURNS_STORAGE_JSONB, turns: legacyTurns, messageCount: 10 }),
      ],
      tableTurnRows,
    );

    // 1) Table-backed conversation: zero legacy TOAST reads
    expect(await turnCount(db, tableConvId)).toBe(10);
    const loadedTable = await loadConversationTurns(db, tableConvId);
    expect(loadedTable).toHaveLength(10);
    expect(loadedTable[0]!.content).toBe("table-0");
    expect(loadedTable[9]!.content).toBe("table-9");

    const tailedTable = await tailTurns(db, tableConvId, 3);
    expect(tailedTable.map((t) => t.content)).toEqual(["table-7", "table-8", "table-9"]);

    const slicedTable = await sliceTurns(db, tableConvId, 7, 3);
    expect(slicedTable.total).toBe(10);
    expect(slicedTable.hasMore).toBe(true);
    expect(slicedTable.nextBefore).toBe(4);
    expect(slicedTable.turns.map((t) => t.content)).toEqual(["table-4", "table-5", "table-6"]);

    expect(stats.legacyTurnsColumnReads).toBe(0);
    expect(stats.legacyExecuteReads).toBe(0);
    expect(stats.tableTurnReads).toBeGreaterThan(0);

    // 2) Legacy JSONB conversation: clean fallback
    expect(await turnCount(db, legacyConvId)).toBe(10);
    const loadedLegacy = await loadConversationTurns(db, legacyConvId);
    expect(loadedLegacy.map((t) => t.content)).toEqual(legacyTurns.map((t) => t.content));
    const tailedLegacy = await tailTurns(db, legacyConvId, 3);
    expect(tailedLegacy.map((t) => t.content)).toEqual(["legacy-7", "legacy-8", "legacy-9"]);
    const slicedLegacy = await sliceTurns(db, legacyConvId, 7, 3);
    expect(slicedLegacy.turns.map((t) => t.content)).toEqual(["legacy-4", "legacy-5", "legacy-6"]);
    expect(slicedLegacy.hasMore).toBe(true);
    expect(slicedLegacy.nextBefore).toBe(4);

    // 3) Unknown conversation & empty bounds
    const missing = "99999999-9999-4999-8999-999999999999";
    expect(await turnCount(db, missing)).toBe(0);
    expect(await tailTurns(db, missing, 5)).toEqual([]);
    expect(await tailTurns(db, tableConvId, 0)).toEqual([]);
    expect(await sliceTurns(db, missing, null, 5)).toEqual({ turns: [], total: 0, hasMore: false, nextBefore: null });
  });

  it("ensureTurnsInTableTx chunks giant conversations in batches of 500, clears legacy turns, preserves updatedAt, and is a zero-work no-op once migrated", async () => {
    const cid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    const origUpdated = "2026-11-01T08:30:00.000Z";
    const bigTurns = Array.from({ length: 1120 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
      created_at: "2026-11-01T08:00:00.000Z",
    }));
    const { db, convMap, getConvTurns, stats } = createInMemoryTurnsDb([
      makeConv(cid, { turns: bigTurns, turnsStorage: TURNS_STORAGE_JSONB, messageCount: 1120, updatedAt: origUpdated }),
    ]);

    const migrated = await ensureTurnsInTableTx(db, cid);
    expect(migrated).toBe(1120);
    expect(stats.insertBatches).toEqual([500, 500, 120]);
    expect(convMap.get(cid)!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
    expect(convMap.get(cid)!.turns).toEqual([]);
    expect(convMap.get(cid)!.messageCount).toBe(1120);
    // updated_at must NOT change during storage migration
    expect(convMap.get(cid)!.updatedAt).toBe(origUpdated);
    const rows = getConvTurns(cid);
    expect(rows).toHaveLength(1120);
    expect(rows[0]!.turnIndex).toBe(0);
    expect(rows[1119]!.turnIndex).toBe(1119);
    expect(rows[1119]!.payload.content).toBe("msg-1119");

    // Second pass must be an exact zero-work no-op
    const prevLegacyReads = stats.legacyTurnsColumnReads;
    const prevBatchLen = stats.insertBatches.length;
    expect(await ensureTurnsInTableTx(db, cid)).toBe(0);
    expect(stats.legacyTurnsColumnReads).toBe(prevLegacyReads);
    expect(stats.insertBatches.length).toBe(prevBatchLen);
  });

  it("appendConversationTurns lazily migrates legacy JSONB, appends only 2 new rows, slims only newly-crossed boundary rows, and deduplicates tail session copies", async () => {
    const cid = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
    const heavyTurn = (idx: number) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      content: `answer-${idx}`,
      ...(idx % 2 === 1
        ? {
            toolCalls: [
              {
                id: `tc-${idx}`,
                name: "run_on_device",
                status: "executed",
                result: {
                  status: "succeeded",
                  stdout: `answer-${idx}`,
                  events: [
                    { kind: "thinking", text: "huge thinking" },
                    { kind: "tool", name: "Bash", detail: "d".repeat(600), output: "o".repeat(800), status: "done" },
                  ],
                },
              },
            ],
          }
        : {}),
    });

    const initial = Array.from({ length: 42 }, (_, i) => heavyTurn(i));
    const { db, convMap, getConvTurns, stats } = createInMemoryTurnsDb([
      makeConv(cid, {
        turns: initial,
        turnsStorage: TURNS_STORAGE_JSONB,
        messageCount: 42,
        config: { _turns_compacted: true, execution_mode: "claude" },
      }),
    ]);

    const res1 = await appendConversationTurns(db, cid, {
      question: "new q 42",
      answer: "new a 43",
      executionMode: "claude",
    });
    expect(res1.messageCount).toBe(44);
    expect(convMap.get(cid)!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
    expect(convMap.get(cid)!.turns).toEqual([]);
    // Batches: 42 migrated rows, then ONLY 2 new rows appended!
    expect(stats.insertBatches).toEqual([42, 2]);
    // Boundary rows updated via single-row PK updates (indices 1 & 3 crossed outside the 40-turn window)
    expect(stats.singleRowTurnUpdates).toEqual([1, 3]);

    const rowsAfter1 = getConvTurns(cid);
    expect(rowsAfter1).toHaveLength(44);
    expect(rowsAfter1[42]!.payload.content).toBe("new q 42");
    expect(rowsAfter1[43]!.payload.content).toBe("new a 43");
    const boundaryRes = ((rowsAfter1[3]!.payload.toolCalls as Array<{ result: Record<string, unknown> }>)[0]!).result;
    expect("events" in boundaryRes).toBe(false);
    expect(boundaryRes.stdout).toBe("");
    // Index 5 is still within the last 40 turns (4..43) -> kept rich verbatim
    const richRes = ((rowsAfter1[5]!.payload.toolCalls as Array<{ result: Record<string, unknown> }>)[0]!).result;
    expect(Array.isArray(richRes.events)).toBe(true);
    expect((richRes.events as unknown[]).length).toBe(2);

    // Append a session-imported copy at the tail (indices 44, 45) and verify dedup replaces only the tail!
    const dupIso = new Date().toISOString();
    await replaceConversationTurnsTx(db, cid, [
      ...rowsAfter1.map((r) => r.payload),
      { role: "user", content: "dedup q", created_at: dupIso, line_number: 99 },
      { role: "assistant", content: "half session reply", created_at: dupIso, line_number: 100 },
    ]);
    stats.insertBatches.length = 0;

    const res2 = await appendConversationTurns(db, cid, {
      question: "dedup q",
      answer: "authoritative run reply",
      userCreatedAt: dupIso,
      executionMode: "claude",
    });
    expect(res2.messageCount).toBe(46);
    // Dedup updated ONLY the 20-turn tail window, never all 46 rows!
    expect(stats.insertBatches).toEqual([20]);
    const rowsAfter2 = getConvTurns(cid);
    expect(rowsAfter2).toHaveLength(46);
    expect(rowsAfter2.filter((r) => r.role === "user" && r.payload.content === "dedup q")).toHaveLength(1);
    expect(rowsAfter2[45]!.payload.content).toBe("authoritative run reply");
  });

  it("truncateConversationTurnsTx (rewind) deletes only turn_index >= keepCount and returns truncated turns for media GC", async () => {
    const cid = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
    const turns = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `t-${i}`,
      ...(i === 4 ? { images: ["/api/media/image/images/ab/deadbeef.png"] } : {}),
    }));
    const { db, convMap, getConvTurns } = createInMemoryTurnsDb([
      makeConv(cid, { turns, turnsStorage: TURNS_STORAGE_JSONB, messageCount: 6 }),
    ]);

    const res = await truncateConversationTurnsTx(db, cid, 4, { updatedAt: "2026-12-12T12:00:00.000Z" });
    expect(res.totalBefore).toBe(6);
    expect(res.keptCount).toBe(4);
    expect(res.removedTurns.map((t) => t.content)).toEqual(["t-4", "t-5"]);
    expect(res.removedTurns[0]!.images).toEqual(["/api/media/image/images/ab/deadbeef.png"]);
    expect(convMap.get(cid)!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
    expect(convMap.get(cid)!.messageCount).toBe(4);
    expect(getConvTurns(cid).map((r) => r.payload.content)).toEqual(["t-0", "t-1", "t-2", "t-3"]);
  });

  it("backfillAskConversationTurns migrates in bounded batches and short-circuits with zero transactions once remaining=0", async () => {
    const convs: FakeConvRow[] = [
      ...Array.from({ length: 5 }, (_, i) =>
        makeConv(`eeeeeeee-eeee-4eee-8eee-eeeeeeeeee0${i}`, {
          turns: [{ role: "user", content: `old-${i}` }],
          turnsStorage: TURNS_STORAGE_JSONB,
          messageCount: 1,
          updatedAt: new Date(Date.parse("2026-12-10T00:00:00Z") + i * 60_000).toISOString(),
        }),
      ),
      makeConv("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee99", {
        turns: [],
        turnsStorage: TURNS_STORAGE_TABLE,
        messageCount: 1,
      }),
    ];
    const { db, convMap, getConvTurns, stats } = createInMemoryTurnsDb(convs, [
      {
        conversationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee99",
        turnIndex: 0,
        role: "user",
        payload: { role: "user", content: "already-table" },
        createdAt: "2026-12-10T00:00:00Z",
      },
    ]);

    // Batch 1: migrates 3 newest legacy conversations, 2 remaining
    const r1 = await backfillAskConversationTurns(db, { batchSize: 3 });
    expect(r1).toEqual({ migrated: 3, remaining: 2 });
    expect(convMap.get("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee04")!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
    expect(getConvTurns("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee04")[0]!.payload.content).toBe("old-4");
    expect(convMap.get("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee00")!.turnsStorage).toBe(TURNS_STORAGE_JSONB);

    // Batch 2: migrates remaining 2
    const r2 = await backfillAskConversationTurns(db, { batchSize: 3 });
    expect(r2).toEqual({ migrated: 2, remaining: 0 });
    expect(convMap.get("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee00")!.turnsStorage).toBe(TURNS_STORAGE_TABLE);

    // Batch 3: zero remaining -> zero transactions opened!
    const txBefore = stats.txCount;
    const r3 = await backfillAskConversationTurns(db, { batchSize: 25 });
    expect(r3).toEqual({ migrated: 0, remaining: 0 });
    expect(stats.txCount).toBe(txBefore);
  });

  it("loadAllUserConversationTurns collects turns from BOTH table-backed and legacy JSONB conversations", async () => {
    const uid = "11111111-1111-4111-8111-111111111111";
    const cTable = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const cLegacy = "ffffffff-ffff-4fff-8fff-fffffffffff2";
    const { db } = createInMemoryTurnsDb(
      [
        makeConv(cTable, { userId: uid, turnsStorage: TURNS_STORAGE_TABLE, turns: [], messageCount: 1 }),
        makeConv(cLegacy, {
          userId: uid,
          turnsStorage: TURNS_STORAGE_JSONB,
          turns: [{ role: "user", content: "from-legacy" }],
          messageCount: 1,
        }),
      ],
      [
        {
          conversationId: cTable,
          turnIndex: 0,
          role: "user",
          payload: { role: "user", content: "from-table" },
          createdAt: "2026-12-12T10:00:00Z",
        },
      ],
    );

    const all = await loadAllUserConversationTurns(db, uid);
    const contents = all.flat().map((t) => String(t.content));
    expect(contents.sort()).toEqual(["from-legacy", "from-table"]);
  });

  it("storage GC reference checks query BOTH ask_conversation_turns and legacy ask_conversations.turns", async () => {
    const { mkdtemp, rm, utimes, writeFile, mkdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const dir = await mkdtemp(join(tmpdir(), "memento-turns-gc-sql-"));
    try {
      const settings = loadSettings({ MEMENTO_SECRET_KEY: "test-secret", MEMENTO_STORAGE_DIR: dir, MEMENTO_REDIS_URL: "none" });
      const imgUrl = await storeImageB64(settings, `data:image/png;base64,${Buffer.from("gc-sql-check").toString("base64")}`);
      const capturedWheres: string[] = [];
      const spyDb = {
        select: () => {
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: (cond: unknown) => {
              capturedWheres.push(flattenSql(cond).text);
              return chain;
            },
            limit: () => Promise.resolve([{ id: "still-referenced" }]),
          };
          return chain;
        },
      } as unknown as Db;

      await cleanupConversationMedia(settings, [{ role: "user", content: "img", images: [imgUrl] }], "11111111-1111-4111-8111-111111111111", { db: spyDb });
      // Step 1 checks storage_object_refs PK index first, Step 2 falls back to batched ask_conversation_turns check
      expect(capturedWheres.length).toBeGreaterThanOrEqual(2);
      expect(capturedWheres[0]).toContain("object_key");
      expect(capturedWheres[1]).toContain("payload");

      // Also verify cleanupOrphanUploadedFiles queries both tables
      const uid = "11111111-1111-4111-8111-111111111111";
      const fileDir = join(dir, "files", "u", uid);
      await mkdir(fileDir, { recursive: true });
      const stalePath = join(fileDir, "stale.bin");
      await writeFile(stalePath, "hello");
      const old = new Date(Date.now() - 48 * 3600_000);
      await utimes(stalePath, old, old);

      capturedWheres.length = 0;
      const gcRes = await cleanupOrphanUploadedFiles(spyDb, settings, 24 * 3600_000, 10);
      expect(gcRes.scanned).toBe(1);
      expect(gcRes.deleted).toBe(0);
      // First checks storage_object_refs PK index, then queries ask_conversation_turns directly via idx_ask_turns_media_refs
      expect(capturedWheres.length).toBeGreaterThanOrEqual(2);
      const turnWhere = capturedWheres.find((w) => w.includes("payload")) ?? "";
      expect(turnWhere).toContain("payload");
      expect(turnWhere).toContain("->'images') IS NOT NULL");

      // When ask_conversation_turns misses AND legacy rows exist, falls back to ask_conversations.turns (turns_storage <> 'table')
      const legacyWheres: string[] = [];
      let legacyStep = 0;
      const legacySpyDb = {
        select: () => {
          const step = legacyStep++;
          // 0: storage_object_refs miss, 1: ask_conversation_turns miss, 2: hasLegacyJsonbConversations hit, 3: legacy turns hit
          const res = step <= 1 ? [] : [{ id: "legacy-ref" }];
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: (cond: unknown) => {
              legacyWheres.push(flattenSql(cond).text);
              return chain;
            },
            limit: () => Promise.resolve(res),
          };
          return chain;
        },
      } as unknown as Db;
      const gcLegacyRes = await cleanupOrphanUploadedFiles(legacySpyDb, settings, 24 * 3600_000, 10, { skipBackfill: true });
      expect(gcLegacyRes.scanned).toBe(1);
      expect(gcLegacyRes.deleted).toBe(0);
      expect(legacyWheres.some((w) => w.includes("payload") && w.includes("->'images') IS NOT NULL"))).toBe(true);
      expect(legacyWheres.some((w) => w.includes("turns_storage") && w.includes("turns"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!TEST_DB)("Wave 2 ask_conversation_turns full Postgres integration", () => {
  it("supports legacy fallback, lazy migration, O(1) pagination, rewind, backfill, user-turn learning, and export/import roundtrip", async () => {
    const ctx = await setupApp();
    try {
      const user = await addUser(ctx.db, { role: "owner", email: "turns-split@example.com" });
      const auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };

      // 1) Seed a legacy JSONB conversation (default turns_storage='jsonb')
      const legacyId = crypto.randomUUID();
      const seededTurns = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `pg-turn-${i}`,
        created_at: new Date(Date.parse("2026-12-12T08:00:00Z") + i * 1000).toISOString(),
      }));
      await ctx.db.insert(askConversations).values({
        id: legacyId,
        userId: user.id,
        title: "legacy-pg",
        turns: seededTurns,
        messageCount: seededTurns.length,
        config: { execution_mode: "claude" },
      });

      // Legacy fallback reads accurately
      expect(await turnCount(ctx.db, legacyId)).toBe(12);
      expect((await tailTurns(ctx.db, legacyId, 2)).map((t) => t.content)).toEqual(["pg-turn-10", "pg-turn-11"]);

      // 2) appendConversationTurns lazily migrates to ask_conversation_turns and clears legacy JSONB
      await appendConversationTurns(ctx.db, legacyId, {
        question: "pg-turn-12",
        answer: "pg-turn-13",
        executionMode: "claude",
      });
      const [afterAppend] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, legacyId));
      expect(afterAppend!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
      expect(afterAppend!.turns).toEqual([]);
      expect(afterAppend!.messageCount).toBe(14);
      const tableRows = await ctx.db
        .select()
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, legacyId));
      expect(tableRows).toHaveLength(14);

      // Table-backed sliceTurns & GET /conversations/:id pagination
      const page = await sliceTurns(ctx.db, legacyId, 10, 4);
      expect(page.total).toBe(14);
      expect(page.hasMore).toBe(true);
      expect(page.nextBefore).toBe(6);
      expect(page.turns.map((t) => t.content)).toEqual(["pg-turn-6", "pg-turn-7", "pg-turn-8", "pg-turn-9"]);

      // 3) Rewind truncates ONLY rows >= keep_turns
      const rewindRes = await ctx.app.request(`/api/ask/conversations/${legacyId}/rewind`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ keep_turns: 10 }),
      });
      expect(rewindRes.status).toBe(200);
      expect(await rewindRes.json()).toMatchObject({ ok: true, keep_turns: 10, removed_turns: 4, total_turns: 10 });
      expect(await turnCount(ctx.db, legacyId)).toBe(10);

      // 4) Seed another legacy conversation so fetchAskUserTurnsSince spans BOTH 'table' and 'jsonb'
      const legacyId2 = crypto.randomUUID();
      await ctx.db.insert(askConversations).values({
        id: legacyId2,
        userId: user.id,
        title: "legacy-pg-2",
        turns: [
          { role: "user", content: "remember legacy user turn", created_at: "2026-12-12T09:00:00Z" },
          { role: "assistant", content: "ok" },
        ],
        messageCount: 2,
        config: {},
      });
      const learned = await fetchAskUserTurnsSince(ctx.db, user.id, "2026-01-01T00:00:00Z");
      const learnedTexts = learned.turns.map((t) => t.content);
      expect(learnedTexts).toContain("pg-turn-0");
      expect(learnedTexts).toContain("remember legacy user turn");

      // 5) Backfill migrates remaining legacy conversation
      const bf = await backfillAskConversationTurns(ctx.db, { batchSize: 10 });
      expect(bf).toEqual({ migrated: 1, remaining: 0 });
      const [afterBf] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, legacyId2));
      expect(afterBf!.turnsStorage).toBe(TURNS_STORAGE_TABLE);
      expect(afterBf!.turns).toEqual([]);

      // 6) Export & Import roundtrip keeps JSON format identical and imports directly into ask_conversation_turns
      const exported = await buildExport(ctx.db, user, { includeFull: true });
      const user2 = await addUser(ctx.db, { role: "viewer", email: "turns-import@example.com" });
      const imported = await runImport(ctx.db, user2, exported.bytes);
      expect(imported.counts.ask_conversations).toBe(2);
      const importedConvs = await ctx.db
        .select()
        .from(askConversations)
        .where(eq(askConversations.userId, user2.id));
      expect(importedConvs.every((c) => c.turnsStorage === TURNS_STORAGE_TABLE && Array.isArray(c.turns) && c.turns.length === 0)).toBe(true);
      const importedTurns = await loadAllUserConversationTurns(ctx.db, user2.id);
      expect(importedTurns.map((t) => t.length).sort((a, b) => a - b)).toEqual([2, 10]);
    } finally {
      await ctx.sql.end();
    }
  });
});
