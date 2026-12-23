import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_INDEXES } from "../src/db/migrate";
import { askConversationTurns } from "../src/db/pulled/schema";
import { resetServerDiagForTests, setServerDiagSink } from "../src/diag-log";
import { resetLocalForTests } from "../src/rate-limit";
import { askRuns } from "../src/services/ask-runs";
import * as askStream from "../src/services/ask-stream";
import { prepareAgentImages } from "../src/services/chat-images";
import {
  ASK_TURNS_MEDIA_REFS_INDEX_WHERE,
  askTurnsMediaRefPredicateForAlias,
  askTurnsMediaRefPredicateForColumn,
  buildImageMediaPatterns,
  extractChatScopedConversationId,
  findConversationReferencingPatterns,
  hasUserMediaObjectRef,
  IDX_ASK_TURNS_MEDIA_REFS_SQL,
  isPartialMediaIndexCoveredKey,
  writeThroughMediaRef,
} from "../src/services/media-ref-lookup";
import * as orchestrator from "../src/services/orchestrator";
import * as planService from "../src/services/plan-service";
import { cleanupConversationMedia, cleanupOrphanUploadedFiles, mediaKey, MEDIA_IMAGE_PREFIX, storeImageB64 } from "../src/services/storage";
import { readFile } from "node:fs/promises";

const SECRET = "media-ref-modular-test-secret-0123456789";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "global-collector-token-0123456789",
    MEMENTO_REDIS_URL: "none",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "viewer@example.com",
    name: "Viewer",
    role: "viewer",
    status: "active",
    collectorToken: "collector-tok-viewer-0123456789",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    avatarUrl: null,
    hashedPassword: null,
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    avatarSettings: {},
    ...overrides,
  };
}

const pgDialect = new PgDialect();

function compileWhere(cond: unknown): { text: string; params: unknown[] } {
  const compiled = pgDialect.sqlToQuery(cond as Parameters<PgDialect["sqlToQuery"]>[0]);
  return { text: compiled.sql, params: compiled.params };
}

function makeSpyDb(
  selectQueue: unknown[][],
  opts: { insertThrows?: Error } = {},
): {
  db: Db;
  wheres: { text: string; params: unknown[] }[];
  inserts: { values: unknown; conflictCalled: boolean }[];
} {
  let selIdx = 0;
  const wheres: { text: string; params: unknown[] }[] = [];
  const inserts: { values: unknown; conflictCalled: boolean }[] = [];

  const db = {
    select: () => {
      const result = selectQueue[selIdx++] ?? [];
      const promise = Promise.resolve(result);
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: (cond: unknown) => {
          wheres.push(compileWhere(cond));
          return chain;
        },
        limit: () => promise,
        then: promise.then.bind(promise),
        catch: promise.catch.bind(promise),
      };
      return chain;
    },
    insert: () => ({
      values: (vals: unknown) => {
        const entry = { values: vals, conflictCalled: false };
        inserts.push(entry);
        const exec = () => (opts.insertThrows ? Promise.reject(opts.insertThrows) : Promise.resolve([]));
        return {
          onConflictDoNothing: () => {
            entry.conflictCalled = true;
            return exec();
          },
          onConflictDoUpdate: () => {
            entry.conflictCalled = true;
            return exec();
          },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => exec().then(res, rej),
        };
      },
    }),
    delete: () => ({ where: async () => [] }),
  } as unknown as Db;

  return { db, wheres, inserts };
}

describe("Task 1: idx_ask_turns_media_refs partial index & shared media-ref-lookup", () => {
  beforeEach(() => {
    clearTokenVersionCacheForTests();
    resetLocalForTests();
    resetServerDiagForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearTokenVersionCacheForTests();
    resetServerDiagForTests();
  });

  it("aligns partial index DDL across media-ref-lookup.ts, migrate.ts, and db/schema.sql with PostgreSQL IMMUTABLE predicate", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261223_018_token_usage_events_and_daily_filters");
    expect(IDEMPOTENT_INDEXES).toContain(IDX_ASK_TURNS_MEDIA_REFS_SQL);
    expect(IDX_ASK_TURNS_MEDIA_REFS_SQL).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_turns_media_refs");
    expect(IDX_ASK_TURNS_MEDIA_REFS_SQL).toContain("ON ask_conversation_turns (conversation_id, turn_index)");
    expect(ASK_TURNS_MEDIA_REFS_INDEX_WHERE).toContain("(payload->'images') IS NOT NULL");
    expect(ASK_TURNS_MEDIA_REFS_INDEX_WHERE).toContain("(payload->'attachments') IS NOT NULL");
    expect(ASK_TURNS_MEDIA_REFS_INDEX_WHERE).toContain("(payload->'files') IS NOT NULL");
    expect(ASK_TURNS_MEDIA_REFS_INDEX_WHERE).toContain("position('/api/media/' in coalesce(payload->>'content', '')) > 0");
    // Ensure we avoid `?` operator in DDL/queries so SQL parsers/drivers never confuse it with placeholders
    expect(ASK_TURNS_MEDIA_REFS_INDEX_WHERE).not.toContain(" ? ");

    const schemaSql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toMatch(/CREATE INDEX idx_ask_turns_media_refs ON public\.ask_conversation_turns USING btree \(conversation_id, turn_index\)/);
    expect(schemaSql).toContain("payload -> 'images'::text");
    expect(schemaSql).toContain("payload -> 'attachments'::text");
    expect(schemaSql).toContain("payload -> 'files'::text");
    expect(schemaSql).toContain("POSITION(('/api/media/'::text) IN (COALESCE((payload ->> 'content'::text), ''::text))) > 0");

    const pg = new PgDialect();
    const compiledAlias = pg.sqlToQuery(askTurnsMediaRefPredicateForAlias("t"));
    const compiledCol = pg.sqlToQuery(askTurnsMediaRefPredicateForColumn(askConversationTurns.payload));
    expect(compiledAlias.params).toEqual([]);
    expect(compiledAlias.sql).toBe(
      "((t.payload->'images') IS NOT NULL OR (t.payload->'attachments') IS NOT NULL OR (t.payload->'files') IS NOT NULL OR position('/api/media/' in coalesce(t.payload->>'content', '')) > 0)",
    );
    expect(compiledCol.params).toEqual([]);
    expect(compiledCol.sql).toContain("->'images') IS NOT NULL");
    expect(compiledCol.sql).toContain("->'attachments') IS NOT NULL");
    expect(compiledCol.sql).toContain("->'files') IS NOT NULL");
    expect(compiledCol.sql).toContain("position('/api/media/' in coalesce(");
    expect(compiledCol.sql).toContain("->>'content', '')) > 0");
  });

  it("classifies partial-index coverage and extracts conversation UUIDs from chat-images/chat-attachments keys", () => {
    const convUuid = "33333333-3333-4333-8333-333333333333";
    expect(isPartialMediaIndexCoveredKey("images/ab/deadbeef.png")).toBe(true);
    expect(isPartialMediaIndexCoveredKey("files/u/1111/doc.pdf")).toBe(true);
    expect(isPartialMediaIndexCoveredKey("videos/u/1111/clip.mp4")).toBe(true);
    expect(isPartialMediaIndexCoveredKey(`chat-images/1111/${convUuid}/image_1.png`)).toBe(false);
    expect(isPartialMediaIndexCoveredKey(`chat-attachments/1111/${convUuid}/att_1.ref`)).toBe(false);

    expect(extractChatScopedConversationId(`chat-images/1111/${convUuid}/image_1.png`)).toBe(convUuid);
    expect(extractChatScopedConversationId(`chat-attachments/1111/${convUuid}/att_1.ref`)).toBe(convUuid);
    expect(extractChatScopedConversationId("chat-images/1111/not-a-uuid/image_1.png")).toBeNull();
    expect(extractChatScopedConversationId("images/ab/deadbeef.png")).toBeNull();

    expect(buildImageMediaPatterns("images/ab/deadbeef.png")).toEqual([
      `%${MEDIA_IMAGE_PREFIX}images/ab/deadbeef.png%`,
      `%${MEDIA_IMAGE_PREFIX}ab/deadbeef.png%`,
    ]);
  });

  it("short-circuits on storage_object_refs PK hit and write-through backfills on partial-indexed fallback hit", async () => {
    const uid = "11111111-1111-4111-8111-111111111111";
    const convId = "22222222-2222-4222-8222-222222222222";
    const key = "images/ab/abcdef0123456789.png";

    // 1) storage_object_refs PK hit -> 1 query, 0 fallback scans, 0 write-through inserts
    const hit = makeSpyDb([[{ objectKey: key }]]);
    expect(await hasUserMediaObjectRef(hit.db, { userId: uid, normalizedKey: key, allowConversationFallback: true })).toBe(true);
    expect(hit.wheres).toHaveLength(1);
    expect(hit.inserts).toHaveLength(0);

    // 2) storage_object_refs miss + partial-indexed fallback hit -> write-through with ON CONFLICT DO NOTHING (and skips legacy turns_storage scan)
    const fallbackHit = makeSpyDb([[], [{ id: convId }]]);
    expect(await hasUserMediaObjectRef(fallbackHit.db, { userId: uid, normalizedKey: key, allowConversationFallback: true })).toBe(true);
    expect(fallbackHit.wheres).toHaveLength(2);
    const fallbackSql = fallbackHit.wheres[1]!.text;
    expect(fallbackSql).toContain('"ask_conversation_turns"."payload"');
    expect(fallbackSql).toContain("->'images') IS NOT NULL");
    expect(fallbackSql).toContain("->'attachments') IS NOT NULL");
    expect(fallbackSql).toContain("->'files') IS NOT NULL");
    expect(fallbackSql).toContain("position('/api/media/' in coalesce(\"ask_conversation_turns\".\"payload\"->>'content', '')) > 0");
    expect(fallbackSql).not.toContain("turns_storage");
    expect(fallbackHit.inserts).toHaveLength(1);
    expect(fallbackHit.inserts[0]!.conflictCalled).toBe(true);
    expect(fallbackHit.inserts[0]!.values).toEqual({
      objectKey: key,
      ownerUserId: uid,
      refType: "conversation",
      refId: convId,
    });

    // 3) write-through DB error degrades gracefully (logs diag, still returns true)
    const diagEvents: string[] = [];
    setServerDiagSink((line) => diagEvents.push(line));
    const failWrite = makeSpyDb([[], [{ id: convId }]], { insertThrows: new Error("transient lock timeout") });
    expect(await hasUserMediaObjectRef(failWrite.db, { userId: uid, normalizedKey: key, allowConversationFallback: true })).toBe(true);
    expect(diagEvents.some((l) => l.includes("mediaRefLookup.writeThrough"))).toBe(true);

    // 4) fallback miss -> returns false, no write-through
    const miss = makeSpyDb([[], []]);
    expect(await hasUserMediaObjectRef(miss.db, { userId: uid, normalizedKey: key, allowConversationFallback: true })).toBe(false);
    expect(miss.inserts).toHaveLength(0);

    // 5) fallback disabled -> only 1 query
    const noFallback = makeSpyDb([[]]);
    expect(await hasUserMediaObjectRef(noFallback.db, { userId: uid, normalizedKey: key, allowConversationFallback: false })).toBe(false);
    expect(noFallback.wheres).toHaveLength(1);

    // 6) writeThroughMediaRef rejects path traversal keys
    const badWrite = makeSpyDb([]);
    expect(await writeThroughMediaRef(badWrite.db, { objectKey: "../etc/passwd", ownerUserId: uid, refId: convId })).toBe(false);
    expect(badWrite.inserts).toHaveLength(0);
  });

  it("GET /api/media/image/* and prepareAgentImages write-through storage_object_refs on fallback hit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-media-wt-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir, MEMENTO_ADMIN_SCOPE: "own" });
      const dataUri = `data:image/png;base64,${Buffer.from("\x89PNG-write-through").toString("base64")}`;
      const storedUrl = await storeImageB64(settings, dataUri);
      const twoSegUrl = storedUrl.replace("/api/media/image/images/", "/api/media/image/");
      const normalized = mediaKey(twoSegUrl.slice(MEDIA_IMAGE_PREFIX.length));
      const user = makeUser({ role: "viewer" });
      const convId = crypto.randomUUID();
      const token = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });

      // Route fallback hit -> 200 + write-through insert
      const routeSpy = makeSpyDb([[user], [], [{ id: convId }]]);
      const app = createApp({ settings, db: routeSpy.db, redis: () => null });
      const res = await app.request(twoSegUrl, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(routeSpy.inserts).toHaveLength(1);
      expect(routeSpy.inserts[0]!.values).toEqual({
        objectKey: normalized,
        ownerUserId: user.id,
        refType: "conversation",
        refId: convId,
      });

      // prepareAgentImages fallback hit -> loads bytes + write-through insert
      const chatImgSpy = makeSpyDb([[], [{ id: convId }]]);
      const prepared = await prepareAgentImages(settings, chatImgSpy.db, user.id, convId, "auto", [twoSegUrl]);
      expect(prepared.data).toHaveLength(1);
      expect(chatImgSpy.inserts).toHaveLength(1);
      expect(chatImgSpy.inserts[0]!.values).toEqual({
        objectKey: normalized,
        ownerUserId: user.id,
        refType: "conversation",
        refId: convId,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("storage-gc cleanupConversationMedia & cleanupOrphanUploadedFiles apply partial index predicate (and PK scope for chat-images)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-gc-partial-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const uid = "11111111-1111-4111-8111-111111111111";
      const convId = "44444444-4444-4444-8444-444444444444";

      // 1) cleanupConversationMedia batched turns query carries partial-index predicate
      const imgUrl = await storeImageB64(settings, `data:image/png;base64,${Buffer.from("gc-partial-idx").toString("base64")}`);
      const convMediaSpy = makeSpyDb([[], [{ conversationId: convId, payload: { images: [imgUrl] } }]]);
      await cleanupConversationMedia(settings, [{ role: "user", content: "hi", images: [imgUrl] }], uid, { db: convMediaSpy.db });
      expect(convMediaSpy.wheres[1]!.text).toContain("->'images') IS NOT NULL");
      expect(convMediaSpy.wheres[1]!.text).toContain("position('/api/media/' in coalesce(");

      // 2) cleanupOrphanUploadedFiles uses partial-index predicate for files/u/ and conversation_id PK filter for chat-images/
      const fileDir = join(dir, "files", "u", uid);
      const chatImgDir = join(dir, "chat-images", uid, convId);
      await mkdir(fileDir, { recursive: true });
      await mkdir(chatImgDir, { recursive: true });
      const staleFile = join(fileDir, "old.pdf");
      const staleChatImg = join(chatImgDir, "image_1.png");
      await writeFile(staleFile, "pdf");
      await writeFile(staleChatImg, "png");
      const old = new Date(Date.now() - 48 * 3600_000);
      await utimes(staleFile, old, old);
      await utimes(staleChatImg, old, old);

      const gcSpy = makeSpyDb([[], [{ id: convId }], [{ id: convId }]]);
      const gcRes = await cleanupOrphanUploadedFiles(gcSpy.db, settings, 24 * 3600_000, 10, { skipBackfill: true });
      expect(gcRes.scanned).toBe(2);
      expect(gcRes.deleted).toBe(0);
      const fileFallbackWhere = gcSpy.wheres.find(
        (w) => w.text.includes("ask_conversation_turns") && w.params.some((p) => String(p).includes("old.pdf")),
      );
      const chatFallbackWhere = gcSpy.wheres.find(
        (w) => w.text.includes("ask_conversation_turns") && w.params.some((p) => String(p).includes("image_1.png")),
      );
      expect(fileFallbackWhere?.text).toContain("->'images') IS NOT NULL");
      expect(chatFallbackWhere?.params).toContain(convId);
      expect(chatFallbackWhere?.text).not.toContain("->'images') IS NOT NULL");

      // 3) Direct findConversationReferencingPatterns honors conversationId + ownerUserId scoping
      const directSpy = makeSpyDb([[{ id: convId }]]);
      expect(
        await findConversationReferencingPatterns(directSpy.db, {
          patterns: ["%/api/media/image/ab/123.png%"],
          ownerUserId: uid,
          conversationId: convId,
          useMediaPartialIndex: true,
        }),
      ).toBe(convId);
      expect(directSpy.wheres[0]!.params).toContain(uid);
      expect(directSpy.wheres[0]!.params).toContain(convId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Task 2: Modularized ask-stream, plan-service & orchestrator facades (< 500 lines & 100% export parity)", () => {
  it("ask-stream facade stays < 500 lines, preserves all exports & resumer registration", async () => {
    const src = await readFile(new URL("../src/services/ask-stream.ts", import.meta.url), "utf8");
    expect(src.split("\n").length).toBeLessThan(500);
    expect(typeof askStream.SSE_HEADERS).toBe("object");
    expect(typeof askStream.formatAskSseFrame).toBe("function");
    expect(typeof askStream.cleanStderrNoise).toBe("function");
    expect(typeof askStream.nextSession).toBe("function");
    expect(typeof askStream.directAgentStream).toBe("function");
    expect(typeof askStream.runResponse).toBe("function");
    expect(typeof askStream.normalizeUuid).toBe("function");
    expect(typeof askRuns.resumers["direct_agent"]).toBe("function");

    expect(askStream.cleanStderrNoise("npm warn deprecated foo\nreal error line")).toBe("real error line");
    expect(askStream.nextSession({ status: "succeeded", session_id: "11111111-1111-4111-8111-111111111111" }, null, null, "claude")).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(askStream.formatAskSseFrame({ type: "delta", text: "ok" })).toBe('data: {"type":"delta","text":"ok"}\n\n');
  });

  it("plan-service facade stays < 500 lines, preserves all exports & core scheduling helpers", async () => {
    const src = await readFile(new URL("../src/services/plan-service.ts", import.meta.url), "utf8");
    expect(src.split("\n").length).toBeLessThan(500);

    const expectedExports = [
      "PLAN_WAKE_CHANNEL",
      "agentDisplayName",
      "agentBinary",
      "modelFamily",
      "modelRoster",
      "agentUsable",
      "stepModel",
      "pickFallbackModel",
      "suggestRecoveryCandidates",
      "canRun",
      "chooseAssignment",
      "refreshQuotas",
      "capabilitySnapshot",
      "agentPenalty",
      "parsePlanJson",
      "newStep",
      "assignSteps",
      "normalizeSteps",
      "excludedModels",
      "planRoster",
      "planProgress",
      "buildStepPrompt",
      "makePlan",
      "finishStep",
      "runStep",
      "advancePlan",
      "wakePlanRunner",
      "tickPlans",
      "startPlanRunner",
      "stopPlanRunner",
      "createPlan",
      "cancelPlan",
      "cancelStep",
      "retryStep",
      "startPlan",
      "replan",
      "editSteps",
      "planOut",
    ] as const;
    for (const sym of expectedExports) {
      expect((planService as Record<string, unknown>)[sym], `plan-service export ${sym}`).toBeDefined();
    }

    expect(planService.agentDisplayName("claude")).toBe("Claude Code");
    expect(planService.agentBinary("antigravity")).toBe("agy");
    expect(planService.parsePlanJson('```json\n{"steps":[{"id":"s1","prompt":"do it"}]}\n```')).toEqual({
      steps: [{ id: "s1", prompt: "do it" }],
    });
    const roster = planService.modelRoster("codex", ["gpt-5", "gpt-5-mini"], { remaining_percent: 80 }, { defaultModel: "gpt-5" });
    expect(roster.usable).toBe(true);
    expect(roster.model).toBe("gpt-5");
    expect(planService.pickFallbackModel(roster, ["gpt-5"], "gpt-5")).toBe("gpt-5-mini");
  });

  it("orchestrator facade stays < 500 lines, preserves all exports & core deadline/device helpers", async () => {
    const src = await readFile(new URL("../src/services/orchestrator.ts", import.meta.url), "utf8");
    expect(src.split("\n").length).toBeLessThan(500);

    const expectedExports = [
      "MAX_AGENT_WALL_MS",
      "createTaskDeadline",
      "resolveAgentBinary",
      "ORCHESTRATOR_SYSTEM_PROMPT",
      "ASK_ONLY_REFUSAL",
      "listUserDevices",
      "AUTO_DEVICE_IDS",
      "pickAutoDevice",
      "resolveDeviceForUser",
      "deviceCwd",
      "deviceEnvBlock",
      "runOnDevice",
      "startTaskOnDevice",
      "waitForTasks",
      "diagnoseAgent",
      "ORPHAN_STOPPED",
      "stopOrphanedAgentTasks",
      "runAgentLoop",
    ] as const;
    for (const sym of expectedExports) {
      expect((orchestrator as Record<string, unknown>)[sym], `orchestrator export ${sym}`).toBeDefined();
    }

    expect(orchestrator.resolveAgentBinary("antigravity")).toBe("agy");
    expect(orchestrator.resolveAgentBinary("claude_code")).toBe("claude");
    expect(orchestrator.deviceCwd("mac (Darwin)", "/Users/dev/memento")).toBe("/Users/dev/memento");
    expect(orchestrator.deviceCwd("mac (Darwin)", "C:\\dev\\memento")).toBeNull();
    const dl = orchestrator.createTaskDeadline({ action: "agent", timeoutMs: 1000, startedAtMs: 1000, nowMs: 1000, maxWallMs: 5000 });
    expect(dl.expired(1500)).toBe(false);
    dl.touch(1800);
    expect(dl.idleDeadline).toBe(2800);
    expect(dl.expired(2800)).toBe(true);
  });

  it("avoids unnecessary documents.content reads in get_conversation and share conversation check, and splits OR in ingest parent lookup", async () => {
    const [orchToolsSrc, shareSrc, ingestSrc] = await Promise.all([
      readFile(new URL("../src/services/orchestrator-tools.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/routes/share.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/services/ingest-service.ts", import.meta.url), "utf8"),
    ]);
    const getConvBlock = orchToolsSrc.slice(orchToolsSrc.indexOf('if (name === "get_conversation")'), orchToolsSrc.indexOf('if (name === "list_daily_summaries")'));
    expect(getConvBlock).not.toContain("db.select().from(documents)");
    expect(getConvBlock).not.toContain("documents.content");

    const shareConvBlock = shareSrc.slice(shareSrc.indexOf('else if (kind === "conversation")'), shareSrc.indexOf("let targetUserId"));
    expect(shareConvBlock).not.toContain("db.select().from(documents)");
    expect(shareConvBlock).not.toContain("documents.content");

    expect(ingestSrc).toContain("async function findParentDocTitle(");
  });
});
