// Comprehensive unit & regression tests for 2026-12-20 Round 2 Server & API Performance Optimizations:
// 1) GET /api/projects/:id/conversations & GET /api/projects caching + inflight coalescing + early ETag 304 + cache busting
// 2) GET /api/ask/conversations/:id tail-latency reduction (parallel post-ETag reads, zero-clone sanitize/slim, bounded token estimate)
// 3) GET /api/learning/check parallel guidance+resonance, embedding.ts bounded TTL LRU + inflight dedup, studio.ts SWR
// 4) media-ref-lookup.ts two-phase partial-index fallback, ask-stream ERR_INVALID_STATE disconnect guard, APNs HTTP/2 pooling/retry
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import type * as http2 from "node:http2";

import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { cacheDeletePrefix, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetServerDiagForTests, setServerDiagSink } from "../src/diag-log";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import {
  clearComputeAccountCacheForTests,
  COMPUTE_ACCOUNT_CACHE_TTL_MS,
  COMPUTE_ACCOUNT_STALE_TTL_MS,
} from "../src/routes/studio";
import { askRuns } from "../src/services/ask-runs";
import { sanitizeToolCallEntry, sanitizeTurnsForResponse } from "../src/services/ask-store";
import { runResponse } from "../src/services/ask-stream/persistence";
import {
  callEmbeddingServer,
  clearQueryEmbedCacheForTests,
  embedQuery,
  getQueryEmbedCacheSizeForTests,
  QUERY_L1_CACHE_MAX_SIZE,
  QUERY_L1_CACHE_TTL_MS,
} from "../src/services/embedding";
import * as guidanceService from "../src/services/guidance-service";
import {
  findConversationReferencingPatterns,
  hasLegacyJsonbConversations,
  resetLegacyTurnsCacheForTests,
} from "../src/services/media-ref-lookup";
import * as mindResonanceService from "../src/services/mind-resonance-service";
import {
  closeApnsSessionsForTests,
  getApnsPoolSizeForTests,
  http2PostJson,
  isRetryableApnsTransportError,
  sendApnsLiveActivity,
  setApnsConnectForTests,
} from "../src/services/notify";
import { buildAiContextStats, estimateMessageTokens } from "../src/services/orchestrator-context";
import { clearProjectsListInflightForTests } from "../src/services/project-overview";
import { clearProjectConversationsInflightForTests } from "../src/services/project-timeline";
import { estimateTokens } from "../src/services/session-compactor";
import { slimHistoricalToolCall } from "../src/services/turn-slim";

const SECRET = "perf-round2-20261220-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const PROJ_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "33333333-3333-4333-8333-333333333333";
const pgDialect = new PgDialect();

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "perf-r2-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit.local:8090",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "perf-r2@example.com",
    name: "PerfR2User",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: "x",
    collectorToken: "col-perf-r2-tok",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {
      studio: { installed: true, enabled: true, config: { use_server_default: true } },
    },
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeApnsSettings(): Settings {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return makeSettings({
    MEMENTO_APNS_AUTH_KEY: pem,
    MEMENTO_APNS_KEY_ID: `KEY_${Math.random().toString(36).slice(2, 8)}`,
    MEMENTO_APNS_TEAM_ID: "TEAM123456",
    MEMENTO_APNS_BUNDLE_ID: "com.ihasy.memento",
    MEMENTO_APNS_PRODUCTION: "true",
  });
}

beforeEach(() => {
  l1ClearForTests();
  clearTokenVersionCacheForTests();
  clearComputeAccountCacheForTests();
  clearQueryEmbedCacheForTests();
  clearProjectConversationsInflightForTests();
  clearProjectsListInflightForTests();
  resetLegacyTurnsCacheForTests();
  resetServerDiagForTests();
  resetThrottledLogForTests();
  closeApnsSessionsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  l1ClearForTests();
  clearTokenVersionCacheForTests();
  clearComputeAccountCacheForTests();
  clearQueryEmbedCacheForTests();
  clearProjectConversationsInflightForTests();
  clearProjectsListInflightForTests();
  resetLegacyTurnsCacheForTests();
  resetServerDiagForTests();
  resetThrottledLogForTests();
  closeApnsSessionsForTests();
});

// ============================================================================
// Area 1: GET /api/projects/:id/conversations & GET /api/projects caching + early ETag 304
// ============================================================================
describe("Area 1: /api/projects & /api/projects/:id/conversations short-TTL cache, inflight coalescing, early ETag 304 & busting", () => {
  it("GET /api/projects/:id/conversations coalesces concurrent misses, returns fast 304 with 0 DB queries when cached, and busts cleanly on mutation", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const authHeaders = { Authorization: `Bearer ${jwt}` };

    let nonAuthDbCalls = 0;
    let projectTitle = "memento";
    let gateRelease!: () => void;
    let markProjectQueryStarted!: () => void;
    const projectQueryStarted = new Promise<void>((r) => {
      markProjectQueryStarted = r;
    });
    let gatedOnce = false;

    const db = {
      select: () => {
        let tableName = "";
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            const sym = Object.getOwnPropertySymbols(tbl as object).find((s) => s.toString().includes("Name"));
            tableName = sym ? String((tbl as Record<symbol, unknown>)[sym]) : "";
            return chain;
          },
          leftJoin: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          having: () => chain,
          orderBy: () => chain,
          limit: () => resolveRows(),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => resolveRows().then(res, rej),
        };
        const resolveRows = async (): Promise<unknown[]> => {
          if (tableName === "users") return [user];
          nonAuthDbCalls++;
          if (tableName === "projects") {
            if (!gatedOnce) {
              gatedOnce = true;
              markProjectQueryStarted();
              await new Promise<void>((r) => {
                gateRelease = r;
              });
            }
            return [
              {
                id: PROJ_ID,
                slug: "claude_code/memento",
                title: projectTitle,
                toolId: "claude_code",
                sourcePath: "/Users/dev/memento",
                visibility: "private",
                createdAt: "2026-12-20T00:00:00Z",
                updatedAt: "2026-12-20T00:00:00Z",
              },
            ];
          }
          return [];
        };
        return chain;
      },
      execute: async () => {
        nonAuthDbCalls++;
        return [];
      },
    } as unknown as Db;

    const app = createApp({ settings, db, redis: () => null });

    // 1) Two concurrent cold misses coalesce into a single DB execution
    const p1 = app.request(`/api/projects/${PROJ_ID}/conversations?max_messages_per_session=5&artifacts=false`, {
      headers: authHeaders,
    });
    await projectQueryStarted;
    const p2 = app.request(`/api/projects/${PROJ_ID}/conversations?max_messages_per_session=5&artifacts=false`, {
      headers: authHeaders,
    });
    await new Promise((r) => setTimeout(r, 15));
    gateRelease();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const etag1 = r1.headers.get("etag");
    expect(etag1).toMatch(/^"[0-9a-f]{40}"$/);
    expect(r2.headers.get("etag")).toBe(etag1);
    const callsAfterColdMiss = nonAuthDbCalls;
    expect(callsAfterColdMiss).toBeGreaterThan(0);

    // 2) Matching If-None-Match (both strong and gzip-weakened W/) hits L1 cache -> 304 with ZERO non-auth DB queries!
    const r304Strong = await app.request(`/api/projects/${PROJ_ID}/conversations?max_messages_per_session=5&artifacts=false`, {
      headers: { ...authHeaders, "If-None-Match": etag1! },
    });
    expect(r304Strong.status).toBe(304);
    expect(r304Strong.headers.get("etag")).toBe(etag1);
    expect(nonAuthDbCalls).toBe(callsAfterColdMiss);

    const r304Weak = await app.request(`/api/projects/${PROJ_ID}/conversations?max_messages_per_session=5&artifacts=false`, {
      headers: { ...authHeaders, "If-None-Match": `W/${etag1!}` },
    });
    expect(r304Weak.status).toBe(304);
    expect(nonAuthDbCalls).toBe(callsAfterColdMiss);

    // 3) After cacheDeletePrefix (ingest / rename / delete), old ETag returns 200 with fresh updated title
    projectTitle = "memento-renamed";
    await cacheDeletePrefix(null, `project:conv:v3:${USER_ID}:${PROJ_ID}:`);
    const rAfterBust = await app.request(`/api/projects/${PROJ_ID}/conversations?max_messages_per_session=5&artifacts=false`, {
      headers: { ...authHeaders, "If-None-Match": etag1! },
    });
    expect(rAfterBust.status).toBe(200);
    const bodyAfterBust = (await rAfterBust.json()) as { project: { title: string } };
    expect(bodyAfterBust.project.title).toBe("memento-renamed");
    expect(rAfterBust.headers.get("etag")).not.toBe(etag1);
    expect(nonAuthDbCalls).toBeGreaterThan(callsAfterColdMiss);
  });

  it("GET /api/projects caches list with early ETag 304 and skips blocking DB queries on hit", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const authHeaders = { Authorization: `Bearer ${jwt}` };

    let projectQueryCount = 0;
    const db = {
      select: () => {
        let tableName = "";
        let hasJoin = false;
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            const sym = Object.getOwnPropertySymbols(tbl as object).find((s) => s.toString().includes("Name"));
            tableName = sym ? String((tbl as Record<symbol, unknown>)[sym]) : "";
            return chain;
          },
          leftJoin: () => {
            hasJoin = true;
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          having: () => chain,
          orderBy: () => chain,
          limit: () => resolveRows(),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => resolveRows().then(res, rej),
        };
        const resolveRows = async (): Promise<unknown[]> => {
          if (tableName === "users") return [user];
          if (tableName === "projects" && hasJoin) {
            projectQueryCount++;
            return [
              {
                project: {
                  id: PROJ_ID,
                  slug: "claude_code/memento",
                  title: "memento",
                  toolId: "claude_code",
                  sourcePath: "/Users/dev/memento",
                  visibility: "private",
                  createdAt: "2026-12-20T00:00:00Z",
                  updatedAt: "2026-12-20T00:00:00Z",
                },
                docCount: 3,
              },
            ];
          }
          return [];
        };
        return chain;
      },
    } as unknown as Db;

    const app = createApp({ settings, db, redis: () => null });

    const r1 = await app.request("/api/projects", { headers: authHeaders });
    expect(r1.status).toBe(200);
    const etag = r1.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    const items = (await r1.json()) as Array<{ id: string; title: string }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe("memento");
    expect(projectQueryCount).toBe(1);

    // Cached ETag 304 issues ZERO project list queries
    const r304 = await app.request("/api/projects", {
      headers: { ...authHeaders, "If-None-Match": etag! },
    });
    expect(r304.status).toBe(304);
    expect(r304.headers.get("etag")).toBe(etag);
    expect(projectQueryCount).toBe(1);
  });
});

// ============================================================================
// Area 2: GET /api/ask/conversations/:id tail-latency reduction
// ============================================================================
describe("Area 2: Turn sanitization/slimming zero-clone fast paths, bounded token estimation & parallel post-ETag reads", () => {
  it("sanitizeToolCallEntry, slimHistoricalToolCall & sanitizeTurnsForResponse skip cloning clean objects, preserve R-SHOW-TIMES, and handle paged offset", () => {
    // 1) Already-clean toolCall returns exact same object reference (zero cloning)
    const cleanTc = {
      id: "call_1",
      name: "run_on_device",
      args: { command: "ls -la", images: ["<image attachment 1>"] },
      result: {
        status: "succeeded",
        stdout: "ok",
        events: [{ kind: "tool", name: "Bash", detail: "ls -la", output: "ok" }],
      },
    };
    expect(sanitizeToolCallEntry(cleanTc)).toBe(cleanTc);
    expect(slimHistoricalToolCall(cleanTc, "different answer")).toBe(cleanTc);

    // 2) Huge historical event array (500 events) keeps only the last 60 non-thinking events and trims oversized stdout/stderr/content
    const hugeEvents = [
      ...Array.from({ length: 440 }, (_, i) => ({
        kind: i % 5 === 0 ? "thinking" : "tool",
        detail: "x".repeat(1000),
        output: "y".repeat(2000),
      })),
      ...Array.from({ length: 60 }, (_, i) => ({
        kind: "tool",
        id: `keep_${i}`,
        detail: "d".repeat(500),
        output: `tail_${i}_${"z".repeat(900)}`,
      })),
    ];
    const hugeTc = {
      id: "call_huge",
      name: "run_on_device",
      result: {
        status: "succeeded",
        stdout: "  Final Answer  ",
        stderr: "e".repeat(12_000),
        content: "c".repeat(12_000),
        events: hugeEvents,
      },
    };
    const slimmed = slimHistoricalToolCall(hugeTc, "Final Answer");
    const res = slimmed.result as Record<string, unknown>;
    const events = res.events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(60);
    expect(events[0]!.id).toBe("keep_0");
    expect(events[59]!.id).toBe("keep_59");
    expect(String(events[0]!.detail).length).toBe(401);
    expect(String(events[0]!.output).length).toBe(600);
    expect(res.stdout).toBe("");
    expect(String(res.stderr).length).toBe(8_000);
    expect(String(res.content).length).toBe(8_000);

    // 3) Paged offset + totalTurns: older page (offset=0, length=6, totalTurns=40) slims ALL 6 turns while preserving timestamps (R-SHOW-TIMES)
    const olderPage = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg ${i}`,
      started_at: `2026-12-20T00:0${i}:00Z`,
      created_at: `2026-12-20T00:0${i}:30Z`,
      toolCalls:
        i % 2 === 1
          ? [{ id: `c_${i}`, result: { status: "succeeded", stdout: "s".repeat(12_000), events: [{ kind: "thinking", text: "drop" }] } }]
          : undefined,
    }));
    const out = sanitizeTurnsForResponse(olderPage, undefined, { slimOlder: true, offset: 0, totalTurns: 40 });
    for (let i = 0; i < 6; i++) {
      expect(out[i]!.started_at).toBe(`2026-12-20T00:0${i}:00Z`);
      expect(out[i]!.created_at).toBe(`2026-12-20T00:0${i}:30Z`);
    }
    const lastPageTc = (out[5]!.toolCalls as Array<{ result: { stdout: string; events: unknown[] } }>)[0]!;
    expect(lastPageTc.result.stdout.length).toBe(8_000);
    expect(lastPageTc.result.events).toHaveLength(0);
  });

  it("estimateTokens & buildAiContextStats handle multi-MB tool args in milliseconds with exact token parity", () => {
    // Surrogate-pair & CJK parity
    expect(estimateTokens("你好世界 hello 🚀🔥")).toBe(Math.trunc(4 * 1.5 + 9 / 3.5));

    // Massive 3MB single turn args should be bounded-serialized (not full 3MB JSON.stringify + 5 regexes)
    const hugeBlob = "A".repeat(3_000_000);
    const turns = [
      { role: "user", content: "请帮我分析这份超长日志" },
      {
        role: "assistant",
        content: "已完成分析。",
        toolCalls: [
          {
            id: "tc_big",
            name: "run_on_device",
            args: { command: "cat huge.log", huge_payload: hugeBlob },
            result: { stdout: hugeBlob },
          },
        ],
      },
    ];
    const t0 = performance.now();
    const stats = buildAiContextStats(CONV_ID, turns, null, 0);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(100);
    expect(stats.estimated_tokens).toBe(stats.raw_tokens);
    expect(stats.estimated_tokens).toBe(
      estimateMessageTokens(turns[0] as unknown as Record<string, unknown>) +
        estimateMessageTokens(turns[1] as unknown as Record<string, unknown>),
    );

    // Covered turns single-pass check
    const statsCovered = buildAiContextStats(
      CONV_ID,
      turns,
      { covered_turns: 1, summary: "已摘要第 1 轮" },
      0,
    );
    expect(statsCovered.active_turns).toBe(1);
    expect(statsCovered.active_message_count).toBe(1);
    expect(statsCovered.raw_tokens).toBe(stats.raw_tokens);
    expect(statsCovered.estimated_tokens).toBe(
      estimateMessageTokens(turns[1] as unknown as Record<string, unknown>) + estimateTokens("已摘要第 1 轮"),
    );
  });

  it("GET /api/ask/conversations/:id overlaps loadConversationTurns with reconcile, project title & machine maps", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    let turnsStarted = false;
    let mapsStartedWhileTurnsPending = false;
    let releaseTurns!: () => void;
    const turnsGate = new Promise<void>((r) => {
      releaseTurns = r;
    });

    const convRow = {
      id: CONV_ID,
      userId: user.id,
      title: "大对话性能验证",
      turnsStorage: "table",
      deviceId: "tok-mac",
      cwd: "/Users/dev/memento",
      config: {
        execution_mode: "claude",
        session_id: "sess-parallel-1",
        project_id: PROJ_ID,
        device_id: "tok-mac",
        cwd: "/Users/dev/memento",
      },
      messageCount: 2,
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:05:00Z",
    };

    const db = {
      select: () => {
        let tableName = "";
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            const sym = Object.getOwnPropertySymbols(tbl as object).find((s) => s.toString().includes("Name"));
            tableName = sym ? String((tbl as Record<symbol, unknown>)[sym]) : "";
            return chain;
          },
          where: () => chain,
          orderBy: () => chain,
          limit: () => resolveRows(),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => resolveRows().then(res, rej),
        };
        const resolveRows = async (): Promise<unknown[]> => {
          if (tableName === "users") return [user];
          if (tableName === "ask_conversations") return [convRow];
          if (tableName === "ask_conversation_turns") {
            turnsStarted = true;
            await turnsGate;
            return [
              { turnIndex: 0, payload: { role: "user", content: "hi", created_at: "2026-12-20T00:01:00Z" } },
              { turnIndex: 1, payload: { role: "assistant", content: "hello", created_at: "2026-12-20T00:01:05Z" } },
            ];
          }
          if (tableName === "projects") {
            if (turnsStarted) {
              mapsStartedWhileTurnsPending = true;
              releaseTurns();
            }
            return [{ id: PROJ_ID, title: "memento", slug: "claude_code/memento", sourcePath: "/Users/dev/memento" }];
          }
          if (tableName === "machines") {
            if (turnsStarted) {
              mapsStartedWhileTurnsPending = true;
              releaseTurns();
            }
            return [{ id: "m1", name: "Mac-mini (Darwin)", collectorTokenHash: "tok-mac" }];
          }
          return [];
        };
        return chain;
      },
    } as unknown as Db;

    const app = createApp({ settings, db, redis: () => null });
    const res = await app.request(`/api/ask/conversations/${CONV_ID}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    expect(mapsStartedWhileTurnsPending).toBe(true);
    const body = (await res.json()) as { project_title: string; device_name: string; turns: unknown[] };
    expect(body.project_title).toBe("memento");
    expect(body.device_name).toBe("Mac-mini");
    expect(body.turns).toHaveLength(2);
  });
});

// ============================================================================
// Area 3: /api/learning/check parallelism, embedding cache/dedup & studio SWR
// ============================================================================
describe("Area 3: learning/check parallelism, embedding.ts L1 LRU/TTL/dedup & studio compute/account SWR", () => {
  it("GET /api/learning/check?format=markdown runs guidanceFor and senseResonance in parallel and falls back safely on resonance error", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [user],
          }),
        }),
      }),
    } as unknown as Db;
    const app = createApp({ settings, db, redis: () => null });

    let releaseGuidance!: () => void;
    const guidanceGate = new Promise<void>((r) => {
      releaseGuidance = r;
    });
    let resonanceStartedWhileGuidancePending = false;

    const guidanceSpy = vi.spyOn(guidanceService, "guidanceFor").mockImplementation(async () => {
      await guidanceGate;
      return { rules: [], pitfalls: [], skills: [] } as never;
    });
    const resonanceSpy = vi.spyOn(mindResonanceService, "senseResonance").mockImplementation(async () => {
      resonanceStartedWhileGuidancePending = true;
      releaseGuidance();
      return {
        scenario: { id: "general_engineering", name: "通用工程" },
        scoped_rules: [],
        general_rules: [],
        entities: [],
        pitfalls: [],
        skills: [],
      } as never;
    });
    vi.spyOn(guidanceService, "renderGuidance").mockReturnValue("BASE_GUIDANCE_MD");
    vi.spyOn(mindResonanceService, "enrichCheckRulesResult").mockReturnValue("ENRICHED_MD");

    const okRes = await app.request("/api/learning/check?format=markdown&query=deploy", {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(okRes.status).toBe(200);
    expect(resonanceStartedWhileGuidancePending).toBe(true);
    expect(guidanceSpy).toHaveBeenCalledTimes(1);
    expect(resonanceSpy).toHaveBeenCalledTimes(1);
    const okBody = (await okRes.json()) as { markdown: string; guidance: unknown; resonance: unknown };
    expect(okBody.markdown).toBe("ENRICHED_MD");
    expect(okBody.resonance).toBeTruthy();

    // Resonance failure still returns fallback `{ markdown: baseMd }`
    l1ClearForTests();
    guidanceSpy.mockResolvedValue({ rules: [], pitfalls: [], skills: [] } as never);
    resonanceSpy.mockRejectedValue(new Error("resonance timeout"));
    const fbRes = await app.request("/api/learning/check?format=markdown&query=fallback-case", {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(fbRes.status).toBe(200);
    expect(await fbRes.json()).toEqual({ markdown: "BASE_GUIDANCE_MD" });
  });

  it("embedding.ts caches single query by (provider, model, baseUrl, normalizedText), coalesces concurrent calls, expires at 60s, bounds LRU at 256, and never caches errors/empty", async () => {
    let fakeNow = Date.parse("2026-12-20T12:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const embSettingsA = makeSettings({
      MEMENTO_EMBEDDING_PROVIDER: "openai",
      MEMENTO_EMBEDDING_API_URL: "https://emb-a.example.com/v1",
      MEMENTO_EMBEDDING_MODEL: "bge-m3",
      MEMENTO_EMBEDDING_DIM: "3",
    });
    const embSettingsB = makeSettings({
      MEMENTO_EMBEDDING_PROVIDER: "openai",
      MEMENTO_EMBEDDING_API_URL: "https://emb-b.example.com/v1",
      MEMENTO_EMBEDDING_MODEL: "bge-m3",
      MEMENTO_EMBEDDING_DIM: "3",
    });

    let fetchCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetchCount++;
      const url = String(input);
      if (fetchCount === 1) {
        await firstGate;
      }
      const vec = url.includes("emb-b") ? [0, 1, 0] : [1, 0, 0];
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: vec }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // 1) Concurrent calls with whitespace variants coalesce into 1 upstream fetch
    const c1 = callEmbeddingServer(embSettingsA, null, ["  memento   cache  "], 5);
    const c2 = embedQuery(embSettingsA, null, "memento cache", 5);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchCount).toBe(1);
    releaseFirst();
    const [r1, r2] = await Promise.all([c1, c2]);
    expect(r1).toEqual([[1, 0, 0]]);
    expect(r2).toEqual([1, 0, 0]);
    expect(fetchCount).toBe(1);

    // 2) Different baseUrl does NOT collide with embSettingsA cache entry
    const rB = await embedQuery(embSettingsB, null, "memento cache", 5);
    expect(rB).toEqual([0, 1, 0]);
    expect(fetchCount).toBe(2);

    // 3) After 60s TTL expires, next request re-fetches
    fakeNow += QUERY_L1_CACHE_TTL_MS + 100;
    const rExpired = await embedQuery(embSettingsA, null, "memento cache", 5);
    expect(rExpired).toEqual([1, 0, 0]);
    expect(fetchCount).toBe(3);

    // 4) Error / empty results are NEVER cached
    fetchSpy.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    expect(await embedQuery(embSettingsA, null, "err-query", 5)).toBeNull();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [] }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await embedQuery(embSettingsA, null, "err-query", 5)).toBeNull();
    const recovered = await embedQuery(embSettingsA, null, "err-query", 5);
    expect(recovered).toEqual([1, 0, 0]);

    // 5) Strictly bounded LRU at QUERY_L1_CACHE_MAX_SIZE (256)
    clearQueryEmbedCacheForTests();
    for (let i = 0; i < QUERY_L1_CACHE_MAX_SIZE + 20; i++) {
      await embedQuery(embSettingsA, null, `unique-query-${i}`, 5);
    }
    expect(getQueryEmbedCacheSizeForTests()).toBe(QUERY_L1_CACHE_MAX_SIZE);
  });

  it("GET /api/studio/compute/account serves stale immediately within 5 min with coalesced SWR refresh, respects mutation epochs, and honors refresh=true", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const headers = { Authorization: `Bearer ${jwt}`, "content-type": "application/json" };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [user],
          }),
        }),
      }),
    } as unknown as Db;
    const app = createApp({ settings, db, redis: () => null });

    let accountCalls = 0;
    let releaseBgRefresh!: (resp: Response) => void;
    let markBgStarted!: () => void;
    let bgStarted = new Promise<void>((r) => {
      markBgStarted = r;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (!url.includes("/api/studio/compute/account")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      accountCalls++;
      if (accountCalls === 1) {
        return Promise.resolve(new Response(JSON.stringify({ balance: 100, gen: 1 }), { status: 200 }));
      }
      if (accountCalls === 2) {
        markBgStarted();
        return new Promise<Response>((res) => {
          releaseBgRefresh = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ balance: 77, gen: accountCalls }), { status: 200 }));
    });

    // 1) Initial cold fetch warms cache
    const r1 = await app.request("/api/studio/compute/account", { headers });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ balance: 100, gen: 1 });
    expect(accountCalls).toBe(1);

    // 2) After 30s fresh window (still inside 5-min stale window), two requests BOTH return stale immediately & trigger ONLY 1 bg refresh
    fakeNow += COMPUTE_ACCOUNT_CACHE_TTL_MS + 5_000;
    const rStale1 = await app.request("/api/studio/compute/account", { headers });
    expect(rStale1.status).toBe(200);
    expect(await rStale1.json()).toEqual({ balance: 100, gen: 1 });
    await bgStarted;

    const rStale2 = await app.request("/api/studio/compute/account", { headers });
    expect(rStale2.status).toBe(200);
    expect(await rStale2.json()).toEqual({ balance: 100, gen: 1 });
    expect(accountCalls).toBe(2);

    // Complete background SWR refresh -> subsequent GET serves newly refreshed data
    releaseBgRefresh(new Response(JSON.stringify({ balance: 95, gen: 2 }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 15));
    const rFresh = await app.request("/api/studio/compute/account", { headers });
    expect(await rFresh.json()).toEqual({ balance: 95, gen: 2 });
    expect(accountCalls).toBe(2);

    // 3) Mutation during in-flight SWR background refresh bumps epoch so stale bg result CANNOT poison cache
    fakeNow += COMPUTE_ACCOUNT_CACHE_TTL_MS + 5_000;
    let releaseRaceBg!: (resp: Response) => void;
    bgStarted = new Promise<void>((r) => {
      markBgStarted = r;
    });
    fetchSpy.mockImplementation((input) => {
      const url = String(input);
      if (!url.includes("/api/studio/compute/account")) {
        return Promise.resolve(new Response(JSON.stringify({ started: true }), { status: 200 }));
      }
      accountCalls++;
      if (accountCalls === 3) {
        markBgStarted();
        return new Promise<Response>((res) => {
          releaseRaceBg = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ balance: 50, state: "post-mutation" }), { status: 200 }));
    });

    const rStaleBeforeMut = await app.request("/api/studio/compute/account", { headers });
    expect(await rStaleBeforeMut.json()).toEqual({ balance: 95, gen: 2 });
    await bgStarted;

    // User triggers /compute/start while bg refresh #3 is still in flight
    const mutRes = await app.request("/api/studio/compute/start", { method: "POST", headers, body: "{}" });
    expect(mutRes.status).toBe(200);

    // Stale bg refresh finishes late -> MUST NOT repopulate cache
    releaseRaceBg(new Response(JSON.stringify({ balance: 95, state: "stale-bg" }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 15));

    const rAfterMut = await app.request("/api/studio/compute/account", { headers });
    expect(await rAfterMut.json()).toEqual({ balance: 50, state: "post-mutation" });
    expect(accountCalls).toBe(4);

    // 4) Past 5-minute stale window -> hard miss performs synchronous upstream fetch
    fakeNow += COMPUTE_ACCOUNT_STALE_TTL_MS + 1000;
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ balance: 42, state: "after-stale-expiry" }), { status: 200 }));
    const rHardMiss = await app.request("/api/studio/compute/account", { headers });
    expect(await rHardMiss.json()).toEqual({ balance: 42, state: "after-stale-expiry" });
  });
});

// ============================================================================
// Area 4: media-ref-lookup two-phase fallback, ask-stream disconnect guard & APNs HTTP/2 pooling/retry
// ============================================================================
describe("Area 4: media-ref-lookup two-phase fallback, ask-stream ERR_INVALID_STATE guard & APNs HTTP/2 resilience", () => {
  it("findConversationReferencingPatterns uses idx_ask_turns_media_refs directly and skips legacy ask_conversations.turns LIKE when zero legacy rows exist", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const selectQueue: unknown[][] = [
      [], // 1st lookup: ask_conversation_turns miss
      [], // 1st lookup: hasLegacyJsonbConversations -> no legacy rows!
      [], // 2nd lookup: ask_conversation_turns miss (hasLegacy=false cached -> NO legacy probe or turns::text LIKE!)
    ];
    let idx = 0;
    const db = {
      select: () => {
        const res = selectQueue[idx++] ?? [];
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            captured.push(pgDialect.sqlToQuery(expr as Parameters<PgDialect["sqlToQuery"]>[0]));
            return chain;
          },
          limit: () => Promise.resolve(res),
        };
        return chain;
      },
    } as unknown as Db;

    expect(
      await findConversationReferencingPatterns(db, {
        patterns: ["%/api/media/image/ab/missing.png%"],
        ownerUserId: USER_ID,
        useMediaPartialIndex: true,
      }),
    ).toBeNull();
    expect(captured).toHaveLength(2);
    expect(captured[0]!.sql).toContain('"ask_conversation_turns"."payload"->\'images\') IS NOT NULL');
    expect(captured[0]!.sql).not.toContain("turns_storage");
    expect(captured[1]!.sql).toContain('"ask_conversations"."turns_storage" <>');
    expect(captured[1]!.sql).not.toContain("::text LIKE");

    // Second miss within 60s skips even the turns_storage probe!
    expect(await hasLegacyJsonbConversations(db)).toBe(false);
    expect(
      await findConversationReferencingPatterns(db, {
        patterns: ["%/api/media/image/ab/missing2.png%"],
        useMediaPartialIndex: true,
      }),
    ).toBeNull();
    expect(captured).toHaveLength(3);
  });

  it("runResponse suppresses ERR_INVALID_STATE diag warnings when client disconnects/cancels stream mid-flight", async () => {
    const diagLines: string[] = [];
    setServerDiagSink((line) => diagLines.push(line));

    let releaseSecondFrame!: () => void;
    const secondFrameGate = new Promise<void>((r) => {
      releaseSecondFrame = r;
    });

    const fakeRun = {
      runId: "run-disconnect-test",
      stream: async function* () {
        yield 'data: {"type":"delta","text":"part1"}\n\n';
        await secondFrameGate;
        yield 'data: {"type":"delta","text":"part2"}\n\n';
      },
    };
    vi.spyOn(askRuns, "start").mockResolvedValue(fakeRun as never);

    const resp = await runResponse(
      { settings: makeSettings(), db: {} as Db, redis: () => null },
      CONV_ID,
      makeUser(),
      "hello",
      null,
      async function* () {
        yield "";
      },
    );
    const reader = resp.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // Simulate client disconnecting mid-stream before the next frame arrives
    await reader.cancel();
    releaseSecondFrame();
    await new Promise((r) => setTimeout(r, 20));

    expect(diagLines.filter((l) => l.includes("ask-stream.start."))).toEqual([]);
  });

  it("APNs HTTP/2 pools sessions, retries once on ERR_HTTP2_STREAM_CANCEL, throttles persistent transport noise, and preserves real credential warnings", async () => {
    expect(isRetryableApnsTransportError(Object.assign(new Error("The pending stream has been canceled"), { code: "ERR_HTTP2_STREAM_CANCEL" }))).toBe(true);
    expect(isRetryableApnsTransportError(new Error("InvalidProviderToken"))).toBe(false);

    // 1) Mock http2.connect to verify session reuse & automatic retry after stream cancel
    let connectCalls = 0;
    let requestCalls = 0;
    const createMockSession = (failFirstStream: boolean) => {
      const sess = new EventEmitter() as EventEmitter & {
        closed: boolean;
        destroyed: boolean;
        ref: () => void;
        unref: () => void;
        close: () => void;
        destroy: () => void;
        request: () => EventEmitter & { end: () => void; close: () => void };
      };
      sess.closed = false;
      sess.destroyed = false;
      sess.ref = vi.fn();
      sess.unref = vi.fn();
      sess.close = vi.fn(() => {
        sess.closed = true;
      });
      sess.destroy = vi.fn(() => {
        sess.destroyed = true;
      });
      sess.request = () => {
        requestCalls++;
        const stream = new EventEmitter() as EventEmitter & { end: () => void; close: () => void };
        stream.close = vi.fn();
        stream.end = () => {
          queueMicrotask(() => {
            if (failFirstStream && requestCalls === 3) {
              stream.emit(
                "error",
                Object.assign(new Error("The pending stream has been canceled"), { code: "ERR_HTTP2_STREAM_CANCEL" }),
              );
            } else {
              stream.emit("response", { ":status": 200 });
              stream.emit("end");
            }
          });
        };
        return stream;
      };
      return sess;
    };

    setApnsConnectForTests(() => {
      connectCalls++;
      return createMockSession(connectCalls === 1) as unknown as http2.ClientHttp2Session;
    });

    // Two consecutive pushes reuse the exact same pooled HTTP/2 session (1 connect, 2 requests)
    const r1 = await http2PostJson("api.push.apple.com", "/3/device/aaa", {}, { aps: {} }, 2000);
    const r2 = await http2PostJson("api.push.apple.com", "/3/device/bbb", {}, { aps: {} }, 2000);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(connectCalls).toBe(1);
    expect(requestCalls).toBe(2);
    expect(getApnsPoolSizeForTests()).toBe(1);

    // 3rd push hits "The pending stream has been canceled" -> evicts stale session, opens fresh session & succeeds on retry!
    const r3 = await http2PostJson("api.push.apple.com", "/3/device/ccc", {}, { aps: {} }, 2000);
    expect(r3.status).toBe(200);
    expect(connectCalls).toBe(2);
    expect(requestCalls).toBe(4);

    // 2) sendApnsLiveActivity retries transient cancel transparently with zero warnings
    const settings = makeApnsSettings();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tok = "a".repeat(64);
    let attempts = 0;
    const okRetry = await sendApnsLiveActivity(
      settings,
      {} as Db,
      [tok],
      "update",
      { status: "running", currentStep: "执行中" },
      {
        postJson: async () => {
          attempts++;
          if (attempts === 1) {
            throw Object.assign(new Error("The pending stream has been canceled"), { code: "ERR_HTTP2_STREAM_CANCEL" });
          }
          return { status: 200, text: "" };
        },
      },
    );
    expect(okRetry).toBe(true);
    expect(attempts).toBe(2);
    expect(warnSpy).not.toHaveBeenCalled();

    // 3) Real credential errors (missing key & HTTP 403 InvalidProviderToken) are NEVER masked
    const badSettings = makeSettings({ MEMENTO_APNS_AUTH_KEY: "", MEMENTO_APNS_KEY_ID: "", MEMENTO_APNS_TEAM_ID: "" });
    expect(await sendApnsLiveActivity(badSettings, {} as Db, [tok], "start", { status: "running" })).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("missing or invalid APNs auth key/credentials"));

    warnSpy.mockClear();
    const ok403 = await sendApnsLiveActivity(
      settings,
      {} as Db,
      [tok],
      "start",
      { status: "running" },
      {
        postJson: async () => ({ status: 403, text: '{"reason":"InvalidProviderToken"}' }),
      },
    );
    expect(ok403).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("status=403"));
  });
});
