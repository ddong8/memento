// Regression & contract tests for Memento v1.0.235 Server, DB & Embedding Optimizations:
// 1) P0: Large-file streaming OOM guard (skipStreamMiddleware + local update ETag 304)
// 2) P0: MEMENTO_REMOTE_EXEC=0 enforcement on blueprints/missions/plans + GET approve HTML confirmation + POST form/JSON
// 3) P0: Migration 20261222_017_perf_indexes_and_hot_tuning + schema.sql parity + stale partial index rebuild
// 4) P0: Live Postgres hotspot fixes (session-timeline incremental, DELETE media-only lookup, LATERAL observations,
//        batched graph dedup, batched message-audit resync, content-staging MAX_INPUT_CHARS & hint)
// 5) P1: document_versions throttle & batched pruner, embedding UNNEST/QUIET_SECONDS/Bearer, project-maintenance bounds,
//        knowledge-retry projection, media-ref-lookup chat PK, injection 600s TTL, tools days/project/limit,
//        lan-hello proxy trust, cache Pub/Sub zero-MGET fast path, build/Dockerfile minification & map exclusion.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Redis } from "ioredis";
import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp, skipStreamMiddleware } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import {
  cacheGet,
  cacheSet,
  handleBustMessage,
  l1ClearForTests,
  setPubsubReadyForTests,
} from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  CURRENT_SCHEMA_VERSION,
  dropPartialIndexIfPredicateStale,
  IDEMPOTENT_ALTERS,
  IDEMPOTENT_INDEXES,
  LZ4_COLUMNS,
  REDUNDANT_INDEX_DROPS,
} from "../src/db/migrate";
import { REMOTE_EXEC_DISABLED } from "../src/http";
import { cameFromLan } from "../src/routes/ingest";
import { PROFILE_INJECTION_CACHE_TTL_SEC } from "../src/routes/profile";
import { SKILLS_INJECTION_CACHE_TTL_SEC } from "../src/routes/skills";
import * as biz from "../src/services/business-blueprint";
import {
  dropPending,
  resetStagingHintForTests,
  shouldStage,
  STAGE_MIN_CHARS,
  stageDelta,
  STAGED_DOCS_REDIS_KEY,
  withPending,
} from "../src/services/content-staging";
import { embedDocument, embedTexts, QUIET_SECONDS as EMBED_QUIET_SECONDS } from "../src/services/embedding";
import { deduplicateAndPruneGraph } from "../src/services/graph-service";
import { DOC_VERSION_THROTTLE_MS } from "../src/services/ingest-service";
import { hasUserMediaObjectRef } from "../src/services/media-ref-lookup";
import { auditDue } from "../src/services/message-audit";
import * as missionService from "../src/services/mission-service";
import { executeKnowledgeTool } from "../src/services/orchestrator-tools";
import { consolidateProjectsIfNeeded } from "../src/services/project-maintenance";
import { getProjectBlueprintData } from "../src/services/project-overview";
import { runKnowledgeRetry } from "../src/services/scheduler/digest-jobs";
import { DOC_VERSIONS_MAX_BATCHES, pruneOldDocumentVersions } from "../src/services/scheduler/maintenance-jobs";
import { SYNC_DEBOUNCE_MS, syncConversation, TIMELINE_FMT_VERSION } from "../src/services/session-timeline";
import { MAX_INPUT_CHARS } from "../src/services/tokenize";

const pg = new PgDialect();
const SECRET = "test-round5-secret-key-for-unit-tests-only";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const PROJ_ID = "22222222-2222-4222-8222-222222222222";
const MISSION_ID = "33333333-3333-4333-8333-333333333333";
const PLAN_ID = "44444444-4444-4444-8444-444444444444";
const CONV_ID = "55555555-5555-4555-8555-555555555555";
const DOC_ID = "66666666-6666-4666-8666-666666666666";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: "dummy-password-hash",
    collectorToken: "test-user-collector-token",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeQueueDb(selectQueue: unknown[][] = [], executeQueue: unknown[][] = []) {
  const captured = {
    selectCols: [] as Record<string, unknown>[],
    wheres: [] as { sql: string; params: unknown[] }[],
    limits: [] as number[],
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as Record<string, unknown>[],
    inserts: [] as Record<string, unknown>[],
    deletes: 0,
  };
  let selIdx = 0;
  let execIdx = 0;

  const makeSelectChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: (expr: unknown) => {
        if (expr) captured.wheres.push(compileSql(expr));
        return chain;
      },
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: (n: number) => {
        captured.limits.push(n);
        return chain;
      },
      for: () => chain,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
    };
    return chain;
  };

  const dbObj: Record<string, unknown> = {
    select: (cols?: Record<string, unknown>) => {
      if (cols) captured.selectCols.push(cols);
      return makeSelectChain(selectQueue[selIdx++] ?? []);
    },
    selectDistinct: (cols?: Record<string, unknown>) => {
      if (cols) captured.selectCols.push(cols);
      return makeSelectChain(selectQueue[selIdx++] ?? []);
    },
    execute: (expr: unknown) => {
      captured.executes.push(compileSql(expr));
      return Promise.resolve(executeQueue[execIdx++] ?? []);
    },
    update: () => ({
      set: (patch: Record<string, unknown>) => {
        captured.updates.push(patch);
        const updChain: Record<string, unknown> = {
          where: () => updChain,
          returning: async () => [patch],
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return updChain;
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        captured.inserts.push({ vals });
        const insChain: Record<string, unknown> = {
          onConflictDoUpdate: () => insChain,
          onConflictDoNothing: () => insChain,
          returning: async () => [vals],
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return insChain;
      },
    }),
    delete: () => ({
      where: () => {
        captured.deletes++;
        const delChain: Record<string, unknown> = {
          returning: async () => [{ id: CONV_ID }],
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return delChain;
      },
    }),
    transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(dbObj as unknown as Db),
  };
  return { db: dbObj as unknown as Db, captured };
}

afterEach(() => {
  vi.restoreAllMocks();
  l1ClearForTests();
  resetStagingHintForTests();
});

// ============================================================================
// 1. P0: Large-file streaming OOM guard & local update ETag 304
// ============================================================================
describe("1. P0 Large-file streaming OOM guard & local update ETag 304", () => {
  it("skipStreamMiddleware skips update downloads, binary update assets, data export & media images while keeping /check", () => {
    expect(skipStreamMiddleware("/api/system/update/download")).toBe(true);
    expect(skipStreamMiddleware("/api/system/update/Memento-1.0.235-arm64-mac.zip")).toBe(true);
    expect(skipStreamMiddleware("/api/system/update/latest-mac.yml")).toBe(true);
    expect(skipStreamMiddleware("/api/data/export")).toBe(true);
    expect(skipStreamMiddleware("/api/media/image/ab/deadbeef.png")).toBe(true);
    // Keep /api/system/update/check eligible for compression & ETag!
    expect(skipStreamMiddleware("/api/system/update/check")).toBe(false);
  });

  it("local streamed update downloads emit weak size-mtime ETag and honor If-None-Match 304", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-upd-etag-"));
    try {
      const binName = "Memento-1.0.235-arm64-mac.zip";
      const filePath = join(dir, binName);
      await writeFile(filePath, Buffer.from("PK\x03\x04dummy-zip-payload"));
      const st = await stat(filePath);
      const expectedEtag = `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`;

      const { db } = makeQueueDb();
      const app = createApp({ settings: makeSettings({ MEMENTO_UPDATES_DIR: dir }), db, redis: () => null });

      const r1 = await app.request(`/api/system/update/download?file=${binName}`);
      expect(r1.status).toBe(200);
      expect(r1.headers.get("etag")).toBe(expectedEtag);
      expect(await r1.text()).toContain("dummy-zip-payload");

      const r304 = await app.request(`/api/system/update/${binName}`, {
        headers: { "If-None-Match": expectedEtag },
      });
      expect(r304.status).toBe(304);
      expect(r304.headers.get("etag")).toBe(expectedEtag);
      expect(await r304.text()).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 2. P0: MEMENTO_REMOTE_EXEC=0 enforcement + GET approve HTML confirmation
// ============================================================================
describe("2. P0 MEMENTO_REMOTE_EXEC=0 gates & hardened mission approval", () => {
  it("blocks business-blueprint generation, missions, and plans with 403 when MEMENTO_REMOTE_EXEC=0", async () => {
    const settings = makeSettings({ MEMENTO_REMOTE_EXEC: "0" });
    const owner = makeUser();
    const tok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const headers = { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" };

    // 1) POST /api/projects/:id/business-blueprint/generate -> 403
    const bpRoute = makeQueueDb([[owner]]);
    const appBp = createApp({ settings, db: bpRoute.db, redis: () => null });
    expect((await appBp.request(`/api/projects/${PROJ_ID}/business-blueprint/generate`, { method: "POST", headers, body: JSON.stringify({}) })).status).toBe(403);

    // 2) business-blueprint service direct calls
    await expect(
      biz.dispatchGeneration({ settings, db: bpRoute.db, redis: () => null }, owner as never, { id: PROJ_ID, title: "memento", slug: "memento" } as never, null),
    ).rejects.toMatchObject({ status: 403, detail: REMOTE_EXEC_DISABLED });
    expect(await biz.autoGenerateBusinessBlueprints({ settings, db: bpRoute.db, redis: () => null }, owner as never)).toEqual([]);

    // 3) missions routes & service
    const mDb = makeQueueDb([[owner]]);
    const appM = createApp({ settings, db: mDb.db, redis: () => null });
    expect((await appM.request("/api/missions", { method: "POST", headers, body: JSON.stringify({ title: "t", goal: "g" }) })).status).toBe(403);
    expect((await appM.request(`/api/missions/${MISSION_ID}/approve?token=test-approval-token`)).status).toBe(403);
    expect((await appM.request(`/api/missions/${MISSION_ID}/approve`, { method: "POST", headers, body: JSON.stringify({ token: "test-approval-token" }) })).status).toBe(403);
    expect(await missionService.approveMission({ settings, db: mDb.db, redis: () => null }, MISSION_ID, "test-approval-token", owner.id)).toBe(false);

    // 4) plans routes (create, start, replan, retry) -> 403 before touching plan rows or LLM
    for (const path of [
      "/api/plans",
      `/api/plans/${PLAN_ID}/start`,
      `/api/plans/${PLAN_ID}/replan`,
      `/api/plans/${PLAN_ID}/steps/s1/retry`,
    ]) {
      const pDb = makeQueueDb([[owner]]);
      const appP = createApp({ settings, db: pDb.db, redis: () => null });
      const res = await appP.request(path, { method: "POST", headers, body: JSON.stringify({ goal: "refactor" }) });
      expect(res.status, path).toBe(403);
      expect(pDb.captured.inserts).toHaveLength(0);
    }
  });

  it("GET /api/missions/:id/approve renders escaped POST confirmation form without executing; POST approves via form or JSON", async () => {
    const settings = makeSettings({ MEMENTO_REMOTE_EXEC: "1" });
    const approveToken = "test-mission-approve-token-123";
    const waitingMission = {
      id: MISSION_ID,
      userId: USER_ID,
      title: 'Deploy <script>alert("xss")</script>',
      status: "waiting_approval",
      approvalToken: approveToken,
      pendingAction: { action: "exec_shell", command: "rm -rf /tmp/build && echo <ok>", reason: "cleanup" },
      currentStep: 1,
      steps: [],
      context: {},
    };

    // GET renders confirmation HTML with escaped values and performs ZERO updates/inserts
    const getDb = makeQueueDb([[waitingMission]]);
    const appGet = createApp({ settings, db: getDb.db, redis: () => null });
    const getRes = await appGet.request(`/api/missions/${MISSION_ID}/approve?token=${approveToken}`);
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain(`<form method="POST" action="/api/missions/${MISSION_ID}/approve">`);
    expect(html).toContain(`value="${approveToken}"`);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(getDb.captured.updates).toHaveLength(0);
    expect(getDb.captured.inserts).toHaveLength(0);

    // POST with application/x-www-form-urlencoded approves without Bearer JWT using one-shot token
    const formDb = makeQueueDb([[waitingMission], []]);
    const appForm = createApp({ settings, db: formDb.db, redis: () => null });
    const formRes = await appForm.request(`/api/missions/${MISSION_ID}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `token=${encodeURIComponent(approveToken)}`,
    });
    expect(formRes.status).toBe(200);
    expect(await formRes.text()).toContain("高危操作已授权放行");
    expect(formDb.captured.updates.length).toBeGreaterThanOrEqual(1);

    // POST with application/json + token approves and returns JSON
    const jsonDb = makeQueueDb([[waitingMission], []]);
    const appJson = createApp({ settings, db: jsonDb.db, redis: () => null });
    const jsonRes = await appJson.request(`/api/missions/${MISSION_ID}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: approveToken }),
    });
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({ status: "ok", message: "Mission resumed successfully" });

    // POST without token and without auth returns 401
    const unauthRes = await appJson.request(`/api/missions/${MISSION_ID}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(unauthRes.status).toBe(401);
  });
});

// ============================================================================
// 3. P0: Migration 20261222_017 & schema.sql parity
// ============================================================================
describe("3. P0 Migration 20261222_017_perf_indexes_and_hot_tuning & schema.sql parity", () => {
  it("declares all new concurrent indexes, partial index tightening, LZ4 columns, and autovacuum/fillfactor tuning in both migrate.ts and schema.sql", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");

    const idxJoined = IDEMPOTENT_INDEXES.join("\n");
    const dropJoined = REDUNDANT_INDEX_DROPS.join("\n");
    const altJoined = IDEMPOTENT_ALTERS.join("\n");

    expect(idxJoined).toContain("idx_knowledge_entities_user_updated ON knowledge_entities (user_id, updated_at DESC)");
    expect(idxJoined).toContain("idx_knowledge_entities_user_type ON knowledge_entities (user_id, entity_type)");
    expect(idxJoined).toContain("idx_knowledge_obs_observed_at ON knowledge_observations (observed_at DESC)");
    expect(idxJoined).toContain("idx_message_audit_needs_work ON message_audit (outcome, checked_at) WHERE outcome IN ('needs_repair', 'error', 'too_big')");
    expect(idxJoined).toContain("idx_message_audit_resync_pending ON message_audit (checked_at) WHERE detail->>'resync_requested_at' IS NULL AND (detail ?| array['truncated','unvouched','ahead'] OR outcome = 'too_big')");
    expect(idxJoined).toContain("idx_documents_knowledge_status ON documents (knowledge_status) WHERE knowledge_status IN ('failed', 'pending') AND knowledge_attempts < 5");

    expect(dropJoined).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_message_audit_outcome");
    expect(altJoined).toContain("ALTER TABLE message_audit SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05)");
    expect(altJoined).toContain("ALTER TABLE document_pending_deltas SET (autovacuum_vacuum_threshold = 5");
    expect(LZ4_COLUMNS).toContainEqual(["document_pending_deltas", "content"]);
    expect(LZ4_COLUMNS).toContainEqual(["document_embeddings", "chunk_text"]);

    const schemaSql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toContain("CREATE INDEX idx_knowledge_entities_user_updated");
    expect(schemaSql).toContain("CREATE INDEX idx_knowledge_entities_user_type");
    expect(schemaSql).toContain("CREATE INDEX idx_knowledge_obs_observed_at");
    expect(schemaSql).toContain("CREATE INDEX idx_message_audit_needs_work");
    expect(schemaSql).toContain("CREATE INDEX idx_message_audit_resync_pending");
    expect(schemaSql).not.toContain("CREATE INDEX idx_message_audit_outcome");
    expect(schemaSql).toContain("AND (knowledge_attempts < 5)");
    expect(schemaSql).toContain("fillfactor='80', autovacuum_vacuum_scale_factor='0.05'");
    expect(schemaSql).toContain("autovacuum_vacuum_threshold='5'");
  });

  it("dropPartialIndexIfPredicateStale drops legacy wider partial index and skips already-tightened index", async () => {
    const dropped: string[] = [];
    const mkSql = (def: string | null) => {
      const fn = (async () => (def ? [{ def }] : [])) as unknown as postgres.Sql;
      (fn as unknown as Record<string, unknown>).unsafe = async (stmt: string) => {
        dropped.push(stmt);
        return [];
      };
      return fn;
    };

    const stale = await dropPartialIndexIfPredicateStale(
      mkSql("CREATE INDEX idx_documents_knowledge_status ON public.documents USING btree (knowledge_status) WHERE knowledge_status IN ('failed','pending')"),
      "idx_documents_knowledge_status",
      "knowledge_attempts",
    );
    expect(stale).toBe(true);
    expect(dropped).toEqual(['DROP INDEX CONCURRENTLY IF EXISTS "idx_documents_knowledge_status"']);

    dropped.length = 0;
    const fresh = await dropPartialIndexIfPredicateStale(
      mkSql("CREATE INDEX idx_documents_knowledge_status ON public.documents USING btree (knowledge_status) WHERE knowledge_status IN ('failed','pending') AND knowledge_attempts < 5"),
      "idx_documents_knowledge_status",
      "knowledge_attempts",
    );
    expect(fresh).toBe(false);
    expect(dropped).toEqual([]);
  });
});

// ============================================================================
// 4. P0: Live Postgres hotspot fixes
// ============================================================================
describe("4. P0 Live Postgres hotspot fixes", () => {
  it("session-timeline raises SYNC_DEBOUNCE_MS to 2500 and uses incremental append fast-path when table-backed & format-current", async () => {
    expect(SYNC_DEBOUNCE_MS).toBe(2500);

    const convMeta = {
      id: CONV_ID,
      title: "Active Chat",
      userId: USER_ID,
      config: {
        document_id: DOC_ID,
        _timeline_hash: "old-hash",
        _timeline_fmt: TIMELINE_FMT_VERSION,
        _timeline_last_line: 10,
      },
      turnsStorage: "table",
      messageCount: 2,
      updatedAt: "2026-12-22T00:00:00.000Z",
    };
    const docRow = { id: DOC_ID, title: "Active Chat", contentHash: "new-hash", toolId: "claude_code" };
    const deltaMsgs = [
      { lineNumber: 11, role: "user", messageType: "user", content: "新增问题", metadata: {}, timestamp: "2026-12-22T00:05:00.000Z" },
      { lineNumber: 12, role: "assistant", messageType: "assistant", content: "新增回答", metadata: {}, timestamp: "2026-12-22T00:05:05.000Z" },
    ];
    const existingTail = [
      { turnIndex: 1, payload: { role: "assistant", content: "旧回答", created_at: "2026-12-22T00:00:05.000Z", line_number: 10 } },
      { turnIndex: 0, payload: { role: "user", content: "旧问题", created_at: "2026-12-22T00:00:00.000Z", line_number: 9 } },
    ];

    // Select order:
    // 1) conv metadata
    // 2) doc metadata
    // 3) delta messages (line_number > 10)
    // 4) tailTurns (limit 40)
    // 5) locked conv FOR UPDATE
    // 6) bounds check (count=2, maxIdx=1)
    const { db, captured } = makeQueueDb([
      [convMeta],
      [docRow],
      deltaMsgs,
      existingTail,
      [convMeta],
      [{ cnt: 2, maxIdx: 1 }],
    ]);

    const changed = await syncConversation(db, CONV_ID);
    expect(changed).toBe(true);
    // Verify incremental `line_number > 10` query was issued and tailTurns limit=40 was used
    expect(captured.wheres.some((w) => w.sql.includes('"conversation_messages"."line_number" >'))).toBe(true);
    expect(captured.limits).toContain(40);
    // Verify `_timeline_last_line` advanced to 12
    const lastUpd = captured.updates[captured.updates.length - 1]!;
    expect((lastUpd.config as Record<string, unknown>)._timeline_last_line).toBe(12);
  });

  it("DELETE /api/ask/conversations/:id queries storage_object_refs + partial idx_ask_turns_media_refs instead of full loadConversationTurns", async () => {
    const owner = makeUser();
    const tok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    // Select order: 1) currentUser 2) existing conv meta 3) storage_object_refs 4) media-bearing ask_conversation_turns
    const { db, captured } = makeQueueDb([
      [owner],
      [{ id: CONV_ID, turnsStorage: "table" }],
      [],
      [],
    ]);
    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const res = await app.request(`/api/ask/conversations/${CONV_ID}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(200);
    expect(captured.wheres.some((w) => w.sql.includes('"storage_object_refs"."ref_type"'))).toBe(true);
    expect(captured.wheres.some((w) => w.sql.includes("->'images') IS NOT NULL"))).toBe(true);
  });

  it("project-overview & orchestrator-tools fetch knowledge_observations via UNNEST + CROSS JOIN LATERAL LIMIT 2", async () => {
    const owner = makeUser();
    const ent = { id: "77777777-7777-4777-8777-777777777777", userId: USER_ID, name: "Memento", entityType: "project", summary: "Memory hub", staleAt: null };

    const po = makeQueueDb(
      [
        [{ id: PROJ_ID, title: "Memento", slug: "memento", toolId: "claude_code", sourcePath: "/dev/memento" }],
        [],
        [ent],
        [],
        [],
        [],
        [],
      ],
      [[{ entity_id: ent.id, content: "obs-1", observed_at: "2026-12-22T00:00:00Z" }]],
    );
    await getProjectBlueprintData({ settings: makeSettings(), db: po.db, redis: () => null }, owner as never, PROJ_ID, 0);
    expect(po.captured.executes.some((q) => q.sql.includes("CROSS JOIN LATERAL") && q.sql.includes("LIMIT 2"))).toBe(true);

    const ot = makeQueueDb(
      [[ent], []],
      [[{ entity_id: ent.id, content: "obs-latest", observed_at: "2026-12-22T00:00:00Z" }]],
    );
    const out = await executeKnowledgeTool({ settings: makeSettings(), db: ot.db, redis: () => null }, owner as never, "search_knowledge_graph", { query: "Memento" });
    expect(out.output).toContain("obs-latest");
    expect(ot.captured.executes.some((q) => q.sql.includes("CROSS JOIN LATERAL") && q.sql.includes("LIMIT 2"))).toBe(true);
  });

  it("deduplicateAndPruneGraph delegates entity dedup to entity-canon#mergeDuplicateEntities and marks stale orphans", async () => {
    const { db, captured } = makeQueueDb([], [[], [], []]);
    const res = await deduplicateAndPruneGraph(db, USER_ID);
    expect(res).toEqual({ groups_merged: 0, duplicates_removed: 0, orphans_marked_stale: 0 });
    expect(captured.executes).toHaveLength(3); // 1 canonical entity CTE + 1 parallel-edge collapse + 1 orphan update
    expect(captured.executes[0]!.sql).toContain("WITH obs AS");
    expect(captured.executes[1]!.sql).toContain("DELETE FROM knowledge_relations");
    expect(captured.executes[2]!.sql).toContain("SET stale_at =");
  });

  it("content-staging stages at 16,384 chars, restricts non-conversation dropPending/withPending, and honors Redis staged hint", async () => {
    expect(STAGE_MIN_CHARS).toBe(16_384);
    expect(STAGE_MIN_CHARS).toBeLessThan(MAX_INPUT_CHARS);

    // Non-conversation skips DB completely for dropPending & withPending
    const nonConv = makeQueueDb();
    await dropPending(nonConv.db, DOC_ID, { category: "memory" });
    expect(nonConv.captured.deletes).toBe(0);
    expect(nonConv.captured.selectCols).toHaveLength(0);
    expect(await withPending(nonConv.db, DOC_ID, "note body", { category: "note" })).toBe("note body");
    expect(nonConv.captured.selectCols).toHaveLength(0);

    // Redis staged hint skips Postgres when docId is absent from bootstrapped Redis Set, and queries Postgres when present
    const redisSet = new Set<string>();
    const kv = new Map<string, string>();
    const fakeRedis = {
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      }),
      sadd: vi.fn(async (_k: string, ...vals: string[]) => {
        for (const v of vals) redisSet.add(v);
        return vals.length;
      }),
      srem: vi.fn(async (_k: string, ...vals: string[]) => {
        for (const v of vals) redisSet.delete(v);
        return vals.length;
      }),
      sismember: vi.fn(async (_k: string, v: string) => (redisSet.has(v) ? 1 : 0)),
      expire: vi.fn(async () => 1),
    } as unknown as Redis;

    // Empty table bootstrap -> marks Redis ready -> withPending on un-staged doc hits 0 extra DB queries
    const stagedDb = makeQueueDb([[]]);
    expect(await withPending(stagedDb.db, DOC_ID, "base", { category: "conversation", redis: fakeRedis })).toBe("base");
    expect(stagedDb.captured.selectCols).toHaveLength(1); // only bootstrap query

    // Subsequent un-staged lookup: 0 DB queries!
    expect(await withPending(stagedDb.db, DOC_ID, "base", { category: "conversation", redis: fakeRedis })).toBe("base");
    expect(stagedDb.captured.selectCols).toHaveLength(1);

    // stageDelta adds to Redis set; shouldStage checks MAX_INPUT_CHARS threshold expression
    await stageDelta(stagedDb.db, DOC_ID, "delta-line", fakeRedis);
    expect(redisSet.has(DOC_ID)).toBe(true);
    expect(fakeRedis.sadd).toHaveBeenCalledWith(STAGED_DOCS_REDIS_KEY, DOC_ID);

    const checkDb = makeQueueDb([[{ pastThreshold: true, hasPending: false }]]);
    expect(await shouldStage(checkDb.db, DOC_ID, fakeRedis)).toBe(true);
    expect(checkDb.captured.selectCols[0]).toHaveProperty("pastThreshold");
  });

  it("message-audit requestResyncs aligns with idx_message_audit_resync_pending and uses single batched ANY(uuid[]) UPDATE", async () => {
    const docA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const docB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const machId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    const { db, captured } = makeQueueDb(
      [],
      [
        [], // due docs = 0 (skip audit loop, go straight to requestResyncs)
        [
          { document_id: docA, machine_id: machId, tool_id: "claude_code", relative_path: "a.jsonl" },
          { document_id: docB, machine_id: machId, tool_id: "claude_code", relative_path: "b.jsonl" },
        ],
        [{ collector_token_hash: "test-device-hash" }],
        [], // batched UPDATE
      ],
    );
    const fakeRedis = {
      incr: vi.fn(async () => 1),
      pipeline: vi.fn(() => ({
        rpush: vi.fn(),
        expire: vi.fn(),
        exec: vi.fn(async () => [[null, 1], [null, 1]]),
      })),
    } as unknown as Redis;
    const stats = await auditDue(db, "repair", fakeRedis, 30, 10);
    expect(stats.resync_requested).toBe(2);
    const selectResync = captured.executes[1]!.sql;
    expect(selectResync).toContain("detail ?| array['truncated','unvouched','ahead']");
    const updateResync = captured.executes[3]!.sql;
    expect(updateResync).toContain("UPDATE message_audit");
    expect(updateResync).toContain("WHERE document_id = ANY(");
    expect(captured.executes).toHaveLength(4); // ONE batch UPDATE for both docs, not 2 per-row UPDATEs!
  });
});

// ============================================================================
// 5. P1: Storage, Embedding, Scheduler, Tools, Ingest, Cache, Build & Docker
// ============================================================================
describe("5. P1 Storage, Embedding, Scheduler, Tools, Ingest, Cache & Build optimizations", () => {
  it("pruneOldDocumentVersions loops across batched deletes up to 20 batches and stops on partial batch", async () => {
    expect(DOC_VERSIONS_MAX_BATCHES).toBe(20);
    expect(DOC_VERSION_THROTTLE_MS).toBe(30 * 60_000);

    let batchNo = 0;
    const db = {
      execute: async () => {
        batchNo++;
        if (batchNo <= 2) return Array.from({ length: 5 }, (_, i) => ({ id: `v-${batchNo}-${i}` }));
        return [{ id: "v-3-0" }];
      },
    } as unknown as Db;
    const res = await pruneOldDocumentVersions({ db }, { limit: 5, maxBatches: 20 });
    expect(res).toEqual({ deleted: 11, batches: 3, keep_per_doc: 20, retention_days: 30, limit: 5 });
  });

  it("embedding raises QUIET_SECONDS to 300, forwards Bearer token to local /embed, and upserts via single-plan UNNEST", async () => {
    expect(EMBED_QUIET_SECONDS).toBe(300);

    let seenAuth = "";
    const srv: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seenAuth = String(req.headers.authorization ?? "");
        const parsed = JSON.parse(body) as { texts: string[] };
        const vec = [1, ...new Array<number>(1023).fill(0)];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ embeddings: parsed.texts.map(() => vec) }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (srv.address() as AddressInfo).port;
      const settings = makeSettings({
        MEMENTO_EMBEDDING_PROVIDER: "local",
        MEMENTO_EMBEDDING_SERVER_URL: `http://127.0.0.1:${port}`,
        MEMENTO_EMBEDDING_AUTH_TOKEN: "test-local-embed-token",
      });
      const vecs = await embedTexts(settings, ["hello world"]);
      expect(vecs).toHaveLength(1);
      expect(seenAuth).toBe("Bearer test-local-embed-token");

      const { db, captured } = makeQueueDb([
        [{ content: "A".repeat(250) }],
        [],
      ]);
      const r = await embedDocument(db, settings, {
        id: DOC_ID,
        category: "note",
        contentType: "markdown",
        syncedAt: "2026-12-22T00:00:00.000Z",
      });
      expect(r).toEqual({ status: "ok", sent: 1 });
      const upsertSql = captured.executes[0]!.sql;
      expect(upsertSql).toContain("unnest(");
      expect(upsertSql).toContain("::halfvec(1024)[]");
      expect(upsertSql).toContain("WHERE document_embeddings.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("consolidateProjectsIfNeeded bounds scans to 7 days + LIMIT 500 with narrow metadata projection", async () => {
    const { db, captured } = makeQueueDb([[], [], [], []]);
    await consolidateProjectsIfNeeded(db, true);
    const has7d = captured.wheres.some((w) => w.sql.includes("interval '7 days'"));
    expect(has7d).toBe(true);
    expect(captured.limits.filter((n) => n === 500).length).toBeGreaterThanOrEqual(2);
    // Narrow projection: never selects full `metadata` column
    for (const cols of captured.selectCols) {
      expect("metadata" in cols).toBe(false);
    }
  });

  it("runKnowledgeRetry skips rendered_html and aligns WHERE predicate with literal knowledge_attempts < 5", async () => {
    const { db, captured } = makeQueueDb([[]]);
    const res = await runKnowledgeRetry({ db, settings: makeSettings(), redis: () => null });
    expect(res).toEqual({ scanned: 0, retried: 0, recovered: 0 });
    expect(captured.selectCols[0]).toBeDefined();
    expect("renderedHtml" in captured.selectCols[0]!).toBe(false);
    expect(captured.wheres[0]!.sql).toContain("IN ('failed', 'pending')");
    expect(captured.wheres[0]!.sql).toContain("< 5");
    expect(captured.wheres[0]!.params).toEqual([]);
  });

  it("media-ref-lookup extracts conversationId for chat-images/ and chat-attachments/ keys to hit PK", async () => {
    const keyImg = `chat-images/${USER_ID}/${CONV_ID}/image_1.png`;
    const q1 = makeQueueDb([[], [{ id: CONV_ID }]]);
    expect(await hasUserMediaObjectRef(q1.db, { userId: USER_ID, normalizedKey: keyImg, allowConversationFallback: true })).toBe(true);
    expect(q1.captured.wheres[1]!.sql).toContain('"ask_conversation_turns"."conversation_id" =');
    expect(q1.captured.wheres[1]!.params).toContain(CONV_ID);

    const keyAtt = `chat-attachments/${USER_ID}/${CONV_ID}/att_1.pdf.ref`;
    const q2 = makeQueueDb([[], [{ id: CONV_ID }]]);
    expect(await hasUserMediaObjectRef(q2.db, { userId: USER_ID, normalizedKey: keyAtt, allowConversationFallback: true })).toBe(true);
    expect(q2.captured.wheres[1]!.sql).toContain('"ask_conversation_turns"."conversation_id" =');
    expect(q2.captured.wheres[1]!.params).toContain(CONV_ID);
  });

  it("profile_injection & skills_injection cache TTLs are 600s and GET /api/tools/:toolId/files supports days, project & limit<=500", async () => {
    expect(PROFILE_INJECTION_CACHE_TTL_SEC).toBe(600);
    expect(SKILLS_INJECTION_CACHE_TTL_SEC).toBe(600);

    const owner = makeUser();
    const tok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const { db, captured } = makeQueueDb([[owner], [], []]);
    const app = createApp({ settings: makeSettings(), db, redis: () => null });

    const okRes = await app.request("/api/tools/claude_code/files?days=7&project=memento&limit=500", {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(okRes.status).toBe(200);
    expect(captured.limits).toContain(500);
    const whereJoined = captured.wheres.map((w) => w.sql).join("\n");
    expect(whereJoined).toContain("source_modified_at");
    expect(whereJoined).toContain("ilike");

    const { db: db2 } = makeQueueDb([[owner]]);
    const app2 = createApp({ settings: makeSettings(), db: db2, redis: () => null });
    const badLimit = await app2.request("/api/tools/claude_code/files?limit=501", {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(badLimit.status).toBe(422);
  });

  it("cameFromLan rejects spoofed private X-Forwarded-For from public peer unless trustProxy=true", () => {
    // Public socket peer spoofing private XFF -> MUST reject
    expect(cameFromLan("192.168.1.50", "203.0.113.5", { trustProxy: false })).toBe(false);
    // Missing socket peer with trustProxy=false -> MUST reject
    expect(cameFromLan("192.168.1.50", null, { trustProxy: false })).toBe(false);
    // Direct private/loopback peer -> allowed
    expect(cameFromLan(undefined, "192.168.1.50", { trustProxy: false })).toBe(true);
    expect(cameFromLan(undefined, "127.0.0.1", { trustProxy: false })).toBe(true);
    // Private reverse proxy forwarding private client -> allowed
    expect(cameFromLan("192.168.1.50", "10.42.0.1", { trustProxy: false })).toBe(true);
    // Private reverse proxy forwarding public client -> rejected
    expect(cameFromLan("8.8.8.8, 10.42.0.1", "10.42.0.1", { trustProxy: false })).toBe(false);
    // Explicit trustProxy=true -> honors private XFF, rejects public XFF
    expect(cameFromLan("192.168.1.50", null, { trustProxy: true })).toBe(true);
    expect(cameFromLan("8.8.8.8", null, { trustProxy: true })).toBe(false);
  });

  it("cache.ts skips redundant MGET(epoch) on hot L2 reads/writes when Pub/Sub is connected & bootstrapped, falling back on disconnect", async () => {
    const store = new Map<string, string>();
    const mgetCalls: string[][] = [];
    const fakeRedis = {
      mget: vi.fn(async (...keys: string[]) => {
        mgetCalls.push(keys);
        return keys.map((k) => store.get(k) ?? null);
      }),
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return "OK";
      }),
    } as unknown as Redis;

    setPubsubReadyForTests(true);

    // 1st write bootstraps prefix chain via 1 MGET
    await cacheSet(fakeRedis, "dashboard:u1:overview", { ok: 1 }, 60);
    expect(mgetCalls).toHaveLength(1);

    // Subsequent hot L2 read (bypassing L1 via l1Ttl=0? No, expire L1 by writing same prefix different key)
    // Writing & reading another key under same bootstrapped prefix chain uses 0 additional MGETs!
    await cacheSet(fakeRedis, "dashboard:u1:overview", { ok: 2 }, 60);
    expect(mgetCalls).toHaveLength(1);

    // Simulate peer bust updating local epoch via Pub/Sub -> still 0 MGETs!
    handleBustMessage(JSON.stringify({ prefix: "dashboard:u1:", epochPrefix: "dashboard:u1", epoch: 5, origin: "peer-pod" }));
    await cacheGet(fakeRedis, "dashboard:u1:overview", 3);
    expect(mgetCalls).toHaveLength(1);

    // Disconnect Pub/Sub -> immediately falls back to MGET!
    setPubsubReadyForTests(false);
    await cacheGet(fakeRedis, "dashboard:u1:overview", 3);
    expect(mgetCalls).toHaveLength(2);
  });

  it("build.mjs enables whitespace/syntax minification and Dockerfile strips *.map & --enable-source-maps", async () => {
    const buildSrc = await readFile(new URL("../scripts/build.mjs", import.meta.url), "utf8");
    expect(buildSrc).toContain("minifyWhitespace");
    expect(buildSrc).toContain("minifySyntax");

    const dockerSrc = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
    expect(dockerSrc).toContain("rm -f packages/server/dist/*.map");
    expect(dockerSrc).not.toContain("--enable-source-maps");
  });
});
