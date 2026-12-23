import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_INDEXES, IDEMPOTENT_TABLES } from "../src/db/migrate";
import { errorResponse } from "../src/http";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import {
  optionalNullableString,
  parseJsonBody,
  parseQueryParams,
  queryIntSchema,
  uuidStringSchema,
  z,
} from "../src/lib/validate";
import {
  isTableBackedTurns,
  partitionByTurnsStorage,
  resetAskTurnsBackfillCache,
  TURNS_STORAGE_JSONB,
  TURNS_STORAGE_TABLE,
} from "../src/services/ask-store";
import {
  aggregateMetricsHistory,
  metrics,
  persistMetricsSnapshot,
  type MetricsSnapshotRow,
} from "../src/services/metrics";
import {
  createHeavyJobLimiter,
  runAskTurnsBackfill,
  runMetricsAnomalyCheck,
  SCHEDULED_JOBS,
} from "../src/services/scheduler";
import * as storage from "../src/services/storage";

const REPO_ROOT = resolve(new URL("../../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const SECRET = "arch-20261219-test-secret-0123456789abcdef";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "collector-arch-test-token-0123456789",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_REMOTE_EXEC: "1",
    MEMENTO_BUILD_SHA: "sha-v2-abcdef",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "admin@example.com",
    name: "Admin",
    role: "admin",
    status: "active",
    collectorToken: "tok-admin",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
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

function makeQueueDb(selectResults: unknown[][]): Db {
  let idx = 0;
  const makeSelectChain = () => {
    const result = selectResults[idx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => promise,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return chain;
  };
  return {
    select: () => makeSelectChain(),
    selectDistinct: () => makeSelectChain(),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    insert: () => ({ values: () => ({ returning: () => Promise.resolve([]) }) }),
  } as unknown as Db;
}

describe("Task 1: K3s api-worker isolation & CI checks", () => {
  it("isolates background scheduler into api-worker.yaml without private IPs and wires kustomization + CI", () => {
    const apiTs = readFileSync(join(REPO_ROOT, "deploy/k8s/api-ts.yaml"), "utf8");
    const apiWorker = readFileSync(join(REPO_ROOT, "deploy/k8s/api-worker.yaml"), "utf8");
    const kustomization = readFileSync(join(REPO_ROOT, "deploy/k8s/kustomization.yaml"), "utf8");
    const ciYml = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");

    // api-ts disables scheduler; api-worker runs scheduler with 1 replica & Recreate strategy
    expect(apiTs).toMatch(/name:\s*MEMENTO_ENABLE_SCHEDULER\s*\r?\n\s*value:\s*"false"/);
    expect(apiWorker).toContain("name: api-worker");
    expect(apiWorker).toContain("replicas: 1");
    expect(apiWorker).toContain("type: Recreate");
    expect(apiWorker).toContain("terminationGracePeriodSeconds: 180");
    expect(apiWorker).toMatch(/name:\s*MEMENTO_ENABLE_SCHEDULER\s*\r?\n\s*value:\s*"true"/);
    expect(apiWorker).toMatch(/name:\s*MEMENTO_SKIP_DDL_MIGRATIONS\s*\r?\n\s*value:\s*"1"/);
    expect(apiWorker).toContain("ghcr.io/ddong8/memento-server:latest");
    expect(apiWorker).toContain("--max-old-space-size=1536");
    expect(apiWorker).toContain("mountPath: /data2");
    expect(apiWorker).toContain("path: /health");
    expect(apiWorker).not.toContain("kind: Ingress");
    expect(apiWorker).not.toContain("kind: Service");
    // No private RFC1918 IP addresses in public manifests
    const privateIpRe = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/;
    expect(apiWorker).not.toMatch(privateIpRe);
    expect(kustomization).toContain("- api-worker.yaml");
    expect(ciYml).toContain("node packages/daemon/scripts/build-runners.mjs --check");
  });
});

describe("Task 2: Metrics snapshot persistence & cross-version trend history API", () => {
  beforeEach(() => {
    metrics.resetForTests();
    resetThrottledLogForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defines metrics_snapshots DDL & indexes in migrate.ts and db/schema.sql", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261223_018_token_usage_events_and_daily_filters");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("CREATE TABLE IF NOT EXISTS metrics_snapshots");
    const idxSql = IDEMPOTENT_INDEXES.join("\n");
    expect(idxSql).toContain("idx_metrics_snapshots_captured_at ON metrics_snapshots (captured_at DESC)");
    expect(idxSql).toContain("idx_metrics_snapshots_build_sha ON metrics_snapshots (build_sha, captured_at DESC)");
    const schemaSql = readFileSync(join(REPO_ROOT, "packages/server/db/schema.sql"), "utf8");
    expect(schemaSql).toContain("CREATE TABLE public.metrics_snapshots");
    expect(schemaSql).toContain("CREATE INDEX idx_metrics_snapshots_captured_at");
    expect(schemaSql).toContain("CREATE INDEX idx_metrics_snapshots_build_sha");
  });

  it("persistMetricsSnapshot writes structured row and degrades gracefully with throttled warn on DB error", async () => {
    metrics.recordHttpApi(200, 12);
    metrics.recordHttpApi(500, 88);
    metrics.recordSseFirstChunk(210);
    metrics.recordAiCall("primary", 450, true);
    metrics.recordDeviceWsConnect(3);

    const inserted: Record<string, unknown>[] = [];
    const okDb = {
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          inserted.push(row);
          return Promise.resolve([]);
        },
      }),
    } as unknown as Db;

    const snap = metrics.snapshot({ podId: "api-ts-pod-1", buildSha: "abc123def456" });
    expect(await persistMetricsSnapshot(okDb, snap)).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      podId: "api-ts-pod-1",
      buildSha: "abc123def456",
      httpRequests: 2,
      http5xx: 1,
      aiCalls: 1,
      aiErrors: 0,
      deviceWsConnected: 3,
    });

    // runMetricsAnomalyCheck persists when deps.db is provided
    const checkRes = await runMetricsAnomalyCheck({ db: okDb, settings: makeSettings({ MEMENTO_BUILD_SHA: "sha-sched-1" }) });
    expect(checkRes.persisted).toBe(true);
    expect(inserted).toHaveLength(2);
    expect(inserted[1]!.buildSha).toBe("sha-sched-1");

    // DB failure must never throw and logs throttled warning
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenDb = {
      insert: () => ({
        values: () => Promise.reject(new Error("pg connection refused")),
      }),
    } as unknown as Db;
    expect(await persistMetricsSnapshot(brokenDb, snap)).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("aggregateMetricsHistory computes restart-safe per-version counters, error rates, and excludes zero-traffic worker latency noise", () => {
    const rows: MetricsSnapshotRow[] = [
      // Version v1 on pod-a: monotonic increase 100 -> 150, then restart -> 50 (total = 200, 5xx = 4 -> 2%)
      {
        capturedAt: "2026-12-18T10:00:00Z",
        podId: "api-ts-a",
        buildSha: "v1-aaa",
        httpRequests: 100,
        http5xx: 2,
        httpP50Ms: 20,
        httpP95Ms: 80,
        httpP99Ms: 120,
        sseFirstChunkP95Ms: 300,
        aiCalls: 10,
        aiErrors: 1,
        aiP95Ms: 600,
        deviceWsConnected: 2,
        anomaliesCount: 0,
      },
      {
        capturedAt: "2026-12-18T10:05:00Z",
        podId: "api-ts-a",
        buildSha: "v1-aaa",
        httpRequests: 150,
        http5xx: 3,
        httpP50Ms: 30,
        httpP95Ms: 100,
        httpP99Ms: 160,
        sseFirstChunkP95Ms: 400,
        aiCalls: 20,
        aiErrors: 2,
        aiP95Ms: 800,
        deviceWsConnected: 3,
        anomaliesCount: 0,
      },
      {
        capturedAt: "2026-12-18T10:10:00Z",
        podId: "api-ts-a",
        buildSha: "v1-aaa",
        httpRequests: 50,
        http5xx: 1,
        httpP50Ms: 25,
        httpP95Ms: 90,
        httpP99Ms: 140,
        sseFirstChunkP95Ms: 0,
        aiCalls: 5,
        aiErrors: 0,
        aiP95Ms: 700,
        deviceWsConnected: 2,
        anomaliesCount: 1,
      },
      // Worker pod on same version with 0 HTTP requests should not dilute HTTP latency averages
      {
        capturedAt: "2026-12-18T10:10:00Z",
        podId: "api-worker-1",
        buildSha: "v1-aaa",
        httpRequests: 0,
        http5xx: 0,
        httpP50Ms: 0,
        httpP95Ms: 0,
        httpP99Ms: 0,
        sseFirstChunkP95Ms: 0,
        aiCalls: 0,
        aiErrors: 0,
        aiP95Ms: 0,
        deviceWsConnected: 0,
        anomaliesCount: 0,
      },
      // Newer version v2
      {
        capturedAt: "2026-12-18T11:00:00Z",
        podId: "api-ts-b",
        buildSha: "v2-bbb",
        httpRequests: 200,
        http5xx: 0,
        httpP50Ms: 15,
        httpP95Ms: 45,
        httpP99Ms: 70,
        sseFirstChunkP95Ms: 180,
        aiCalls: 40,
        aiErrors: 2,
        aiP95Ms: 500,
        deviceWsConnected: 5,
        anomaliesCount: 0,
      },
    ];

    const res = aggregateMetricsHistory(rows, { hours: 24, groupBy: "version" });
    expect(res.hours).toBe(24);
    expect(res.group_by).toBe("version");
    expect(res.series).toHaveLength(5);
    expect(res.by_version).toHaveLength(2);

    // Latest version first
    const v2 = res.by_version[0]!;
    expect(v2.build_sha).toBe("v2-bbb");
    expect(v2.samples).toBe(1);
    expect(v2.http_requests).toBe(200);
    expect(v2.http_5xx).toBe(0);
    expect(v2.error_rate_pct).toBe(0);
    expect(v2.ai_calls).toBe(40);
    expect(v2.ai_errors).toBe(2);
    expect(v2.ai_error_rate_pct).toBe(5);

    const v1 = res.by_version[1]!;
    expect(v1.build_sha).toBe("v1-aaa");
    expect(v1.samples).toBe(4);
    expect(v1.http_requests).toBe(200); // 100 + (150-100) + 50
    expect(v1.http_5xx).toBe(4); // 2 + (3-2) + 1
    expect(v1.error_rate_pct).toBe(2);
    expect(v1.http_p50_ms).toBe(25); // avg(20, 30, 25), ignoring 0-traffic worker
    expect(v1.http_p95_ms).toBe(90);
    expect(v1.http_p99_ms).toBe(140);
    expect(v1.sse_first_chunk_p95_ms).toBe(350); // avg(300, 400)
    expect(v1.ai_calls).toBe(25); // 10 + (20-10) + 5
    expect(v1.ai_errors).toBe(2);
    expect(v1.ai_error_rate_pct).toBe(8);
    expect(v1.ai_p95_ms).toBe(700);
  });

  it("GET /api/admin/metrics/history enforces admin auth, validates query bounds, and matches frontend contract", async () => {
    const settings = makeSettings();
    const viewer = makeUser({ id: "66666666-6666-4666-8666-666666666666", role: "viewer" });
    const admin = makeUser({ id: "77777777-7777-4777-8777-777777777777", role: "admin" });
    const viewerToken = await createAccessToken(viewer.id, viewer.role, settings.secretKey, 60, settings.algorithm);
    const adminToken = await createAccessToken(admin.id, admin.role, settings.secretKey, 60, settings.algorithm);

    const viewerApp = createApp({ settings, db: makeQueueDb([[viewer]]), redis: () => null });
    const r403 = await viewerApp.request("/api/admin/metrics/history", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(r403.status).toBe(403);

    // Invalid hours (>720) -> 422
    const badHoursApp = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const r422Hours = await badHoursApp.request("/api/admin/metrics/history?hours=999", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(r422Hours.status).toBe(422);

    // Invalid group_by -> 422
    const badGroupApp = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const r422Group = await badGroupApp.request("/api/admin/metrics/history?group_by=bad", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(r422Group.status).toBe(422);

    // Default query parameters (no hours / group_by) -> 200 with hours=24, group_by="timeline"
    const defApp = createApp({ settings, db: makeQueueDb([[admin], []]), redis: () => null });
    const rDef = await defApp.request("/api/admin/metrics/history", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rDef.status).toBe(200);
    expect(await rDef.json()).toEqual({ hours: 24, group_by: "timeline", series: [], by_version: [] });

    // Valid 200 response matching exact frontend contract keys
    const sampleRows: MetricsSnapshotRow[] = [
      {
        capturedAt: "2026-12-18T12:00:00Z",
        podId: "api-ts-0",
        buildSha: "deadbeef1234",
        httpRequests: 80,
        http5xx: 2,
        httpP50Ms: 18.5,
        httpP95Ms: 62.1,
        httpP99Ms: 110.4,
        sseFirstChunkP95Ms: 240.2,
        aiCalls: 16,
        aiErrors: 1,
        aiP95Ms: 530.8,
        deviceWsConnected: 4,
        anomaliesCount: 0,
      },
    ];
    const okApp = createApp({ settings, db: makeQueueDb([[admin], sampleRows]), redis: () => null });
    const r200 = await okApp.request("/api/admin/metrics/history?hours=48&group_by=timeline", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(r200.status).toBe(200);
    const body = (await r200.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["by_version", "group_by", "hours", "series"]);
    expect(body.hours).toBe(48);
    expect(body.group_by).toBe("timeline");
    const s0 = (body.series as Record<string, unknown>[])[0]!;
    expect(Object.keys(s0).sort()).toEqual([
      "ai_calls",
      "ai_errors",
      "ai_p95_ms",
      "anomalies_count",
      "build_sha",
      "captured_at",
      "device_ws_connected",
      "http_5xx",
      "http_p50_ms",
      "http_p95_ms",
      "http_p99_ms",
      "http_requests",
      "pod_id",
      "sse_first_chunk_p95_ms",
    ]);
    const v0 = (body.by_version as Record<string, unknown>[])[0]!;
    expect(Object.keys(v0).sort()).toEqual([
      "ai_calls",
      "ai_error_rate_pct",
      "ai_errors",
      "ai_p95_ms",
      "build_sha",
      "error_rate_pct",
      "first_seen",
      "http_5xx",
      "http_p50_ms",
      "http_p95_ms",
      "http_p99_ms",
      "http_requests",
      "last_seen",
      "samples",
      "sse_first_chunk_p95_ms",
    ]);
  });
});

describe("Task 3: storage.ts split facade & functional regression", () => {
  it("keeps storage.ts facade compact (<150 lines) and preserves all critical exports & end-to-end local operations", async () => {
    const facadeText = readFileSync(join(REPO_ROOT, "packages/server/src/services/storage.ts"), "utf8");
    const lineCount = facadeText.split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(150);

    // Blueprint anchor symbols & core exports exist on facade
    for (const sym of [
      "startMultipartUpload",
      "uploadMultipartPart",
      "completeMultipartUpload",
      "abortMultipartUpload",
      "storeVideoBytes",
      "storeVideoStream",
      "signVideoLinksInText",
      "cleanupOrphanUploadedFiles",
      "signMediaUrl",
      "mediaSignatureOk",
      "openRangeStream",
      "ensureBucketLifecycle",
      "recordStorageObjectRefs",
      "backfillStorageObjectRefs",
    ]) {
      expect(typeof (storage as Record<string, unknown>)[sym], `missing export ${sym}`).toBe("function");
    }

    // End-to-end local storage roundtrip: upload, range read, multipart, video + link signing
    const dir = await mkdtemp(join(tmpdir(), "memento-storage-split-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const mp = await storage.startMultipartUpload(settings, "files/u/user1/demo.txt", "text/plain");
      expect(mp?.backend).toBe("local");
      const p1 = await storage.uploadMultipartPart(settings, "local", "files/u/user1/demo.txt", mp!.uploadId, 1, Buffer.from("hello "));
      const p2 = await storage.uploadMultipartPart(settings, "local", "files/u/user1/demo.txt", mp!.uploadId, 2, Buffer.from("world"));
      expect(p1 && p2).toBeTruthy();
      expect(
        await storage.completeMultipartUpload(settings, "local", "files/u/user1/demo.txt", mp!.uploadId, "text/plain", [
          { partNumber: 1, etag: p1!.etag },
          { partNumber: 2, etag: p2!.etag },
        ]),
      ).toBe(true);
      const [bytes, ctype] = await storage.getBytes(settings, "files/u/user1/demo.txt");
      expect(bytes?.toString("utf8")).toBe("hello world");
      expect(ctype).toBe("text/plain");

      const rangeBuf = await storage.readFileRange(settings, "files/u/user1/demo.txt", 6, 10);
      expect(rangeBuf?.toString("utf8")).toBe("world");

      const videoUrl = await storage.storeVideoBytes(settings, "u1", "clip.mp4", Buffer.from("fake-mp4-bytes"));
      expect(videoUrl.startsWith(storage.MEDIA_VIDEO_PREFIX)).toBe(true);
      const signedText = storage.signVideoLinksInText(`watch ${videoUrl} now`, SECRET, 1_700_000_000);
      expect(signedText).toContain("?exp=");
      expect(signedText).toContain("&sig=");
      const m = /\/api\/media\/video\/([^?\s]+)\?exp=(\d+)&sig=([a-f0-9]+)/.exec(signedText);
      expect(m).toBeTruthy();
      expect(storage.videoSignatureOk(SECRET, m![1]!, Number(m![2]), m![3], 1_700_000_000)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Task 4: Unified Zod validation (validate.ts) & route compatibility", () => {
  it("emits FastAPI-compatible 422 FieldError[] payloads for invalid JSON, missing fields, wrong types, UUIDs & query bounds", async () => {
    const mini = new Hono();
    mini.onError((err, c) => errorResponse(c, err));

    const bodySchema = z.object({
      title: z.string(),
      user_id: uuidStringSchema,
      note: optionalNullableString,
    });
    const querySchema = z.object({
      hours: queryIntSchema(24, { ge: 1, le: 720 }),
      group_by: z.enum(["timeline", "version"]).optional().default("timeline"),
    });

    mini.post("/items", async (c) => {
      const body = await parseJsonBody(c, bodySchema);
      return c.json(body);
    });
    mini.post("/optional", async (c) => {
      const body = await parseJsonBody(c, z.object({ days: z.number().optional() }), { allowEmpty: true });
      return c.json(body);
    });
    mini.get("/items", (c) => c.json(parseQueryParams(c, querySchema)));

    // 1) Invalid JSON -> 422 json_invalid
    const rJson = await mini.request("/items", { method: "POST", body: "{bad json" });
    expect(rJson.status).toBe(422);
    expect(((await rJson.json()) as { detail: { type: string }[] }).detail[0]!.type).toBe("json_invalid");

    // 2) Missing required fields -> 422 missing
    const rMiss = await mini.request("/items", { method: "POST", body: JSON.stringify({}) });
    expect(rMiss.status).toBe(422);
    const missDetail = ((await rMiss.json()) as { detail: { type: string; loc: string[] }[] }).detail;
    expect(missDetail.some((d) => d.type === "missing" && d.loc[1] === "title")).toBe(true);
    expect(missDetail.some((d) => d.type === "missing" && d.loc[1] === "user_id")).toBe(true);

    // 3) Bad string type + bad UUID -> 422 string_type & uuid_parsing
    const rBad = await mini.request("/items", {
      method: "POST",
      body: JSON.stringify({ title: 123, user_id: "not-a-uuid" }),
    });
    expect(rBad.status).toBe(422);
    const badDetail = ((await rBad.json()) as { detail: { type: string; loc: string[] }[] }).detail;
    expect(badDetail.some((d) => d.type === "string_type" && d.loc[1] === "title")).toBe(true);
    expect(badDetail.some((d) => d.type === "uuid_parsing" && d.loc[1] === "user_id")).toBe(true);

    // 4) Valid body canonicalizes UUID
    const rOk = await mini.request("/items", {
      method: "POST",
      body: JSON.stringify({ title: "ok", user_id: "11111111111141118111111111111111", note: null }),
    });
    expect(rOk.status).toBe(200);
    expect(await rOk.json()).toEqual({ title: "ok", user_id: "11111111-1111-4111-8111-111111111111", note: null });

    // 5) allowEmpty permits empty request body
    const rEmpty = await mini.request("/optional", { method: "POST" });
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({});

    // 6) Query defaults & bounds
    const qDef = await mini.request("/items");
    expect(qDef.status).toBe(200);
    expect(await qDef.json()).toEqual({ hours: 24, group_by: "timeline" });

    const qIntBad = await mini.request("/items?hours=abc");
    expect(qIntBad.status).toBe(422);
    expect(((await qIntBad.json()) as { detail: { type: string }[] }).detail[0]!.type).toBe("int_parsing");

    const qLow = await mini.request("/items?hours=0");
    expect(qLow.status).toBe(422);
    expect(((await qLow.json()) as { detail: { type: string; ctx?: { ge?: number } }[] }).detail[0]).toMatchObject({
      type: "greater_than_equal",
      ctx: { ge: 1 },
    });
  });

  it("keeps core write routes compatible on 422/400 validation errors via createApp", async () => {
    const settings = makeSettings();
    const admin = makeUser({ id: "88888888-8888-4888-8888-888888888888", role: "admin" });
    const token = await createAccessToken(admin.id, admin.role, settings.secretKey, 60, settings.algorithm);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // POST /api/todos missing title -> 422
    const appTodo = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const rTodo = await appTodo.request("/api/todos", { method: "POST", headers, body: JSON.stringify({}) });
    expect(rTodo.status).toBe(422);

    // POST /api/plans blank goal -> 400 (preserved business error)
    const appPlan = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const rPlan = await appPlan.request("/api/plans", { method: "POST", headers, body: JSON.stringify({ goal: "   " }) });
    expect(rPlan.status).toBe(400);

    // POST /api/tasks/dispatch/:id invalid timeout_seconds -> 422
    const appTask = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const rTask = await appTask.request("/api/tasks/dispatch/dev-1", {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "shell", timeout_seconds: 999999 }),
    });
    expect(rTask.status).toBe(422);

    // POST /api/admin/permissions/grant invalid user_id -> 422 uuid_parsing
    const appPerm = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const rPerm = await appPerm.request("/api/admin/permissions/grant", {
      method: "POST",
      headers,
      body: JSON.stringify({ user_id: "bad-uuid", tool_id: "codex" }),
    });
    expect(rPerm.status).toBe(422);
    expect(((await rPerm.json()) as { detail: { type: string }[] }).detail[0]!.type).toBe("uuid_parsing");
  });
});

describe("Task 5: ask-turns-backfill fast-path cache, storage helper consolidation & heavy-job semaphore", () => {
  beforeEach(() => {
    resetAskTurnsBackfillCache();
  });

  it("consolidates turns_storage classification via isTableBackedTurns and partitionByTurnsStorage", () => {
    expect(isTableBackedTurns(TURNS_STORAGE_TABLE)).toBe(true);
    expect(isTableBackedTurns(TURNS_STORAGE_JSONB)).toBe(false);
    expect(isTableBackedTurns(null)).toBe(false);

    const partitioned = partitionByTurnsStorage(
      [
        { id: "c1", turnsStorage: TURNS_STORAGE_TABLE },
        { id: "c2", turnsStorage: TURNS_STORAGE_JSONB },
        { id: "c3", turnsStorage: null },
      ],
      (r) => r.turnsStorage,
    );
    expect(partitioned).toEqual({ tableIds: ["c1"], legacyIds: ["c2", "c3"] });
  });

  it("runAskTurnsBackfill enters fast-path skip after consecutive empty scans and resumes immediately on resetAskTurnsBackfillCache", async () => {
    let dbScans = 0;
    const emptyDb = {
      select: () => {
        dbScans += 1;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Promise.resolve([]),
        };
        return chain;
      },
    } as unknown as Db;

    const deps = { db: emptyDb, settings: makeSettings(), redis: () => null };
    const t0 = 1_700_000_000_000;

    // 1st empty scan hits DB
    const r1 = await runAskTurnsBackfill(deps, { nowMs: t0, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(r1).toEqual({ migrated: 0, remaining: 0 });
    expect(dbScans).toBe(1);

    // 2nd consecutive empty scan hits DB and arms skip window
    const r2 = await runAskTurnsBackfill(deps, { nowMs: t0 + 5_000, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(r2).toEqual({ migrated: 0, remaining: 0 });
    expect(dbScans).toBe(2);

    // 3rd scan within skip window is bypassed (0 DB queries)
    const r3 = await runAskTurnsBackfill(deps, { nowMs: t0 + 10_000, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(r3).toEqual({ migrated: 0, remaining: 0, skipped: true });
    expect(dbScans).toBe(2);

    // After resetAskTurnsBackfillCache (e.g. new ZIP import), next scan hits DB immediately
    resetAskTurnsBackfillCache();
    const r4 = await runAskTurnsBackfill(deps, { nowMs: t0 + 11_000, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(r4).toEqual({ migrated: 0, remaining: 0 });
    expect(dbScans).toBe(3);

    // After skip window naturally expires, scan resumes
    await runAskTurnsBackfill(deps, { nowMs: t0 + 12_000, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(dbScans).toBe(4);
    const rExpired = await runAskTurnsBackfill(deps, { nowMs: t0 + 80_000, skipWindowMs: 60_000, emptyStreakThreshold: 2 });
    expect(rExpired.skipped).toBeUndefined();
    expect(dbScans).toBe(5);
  });

  it("createHeavyJobLimiter serializes concurrent heavy batch jobs and always releases on failure", async () => {
    const limiter = createHeavyJobLimiter(1);
    const order: string[] = [];
    let currentRunning = 0;
    let peakRunning = 0;

    const jobA = limiter.run(async () => {
      currentRunning++;
      peakRunning = Math.max(peakRunning, currentRunning);
      order.push("A:start");
      await new Promise((r) => setTimeout(r, 25));
      order.push("A:end");
      currentRunning--;
      return "A";
    });

    const jobB = limiter.run(async () => {
      currentRunning++;
      peakRunning = Math.max(peakRunning, currentRunning);
      order.push("B:start");
      await new Promise((r) => setTimeout(r, 10));
      currentRunning--;
      throw new Error("boom");
    });

    const jobC = limiter.run(async () => {
      currentRunning++;
      peakRunning = Math.max(peakRunning, currentRunning);
      order.push("C:start");
      currentRunning--;
      return "C";
    });

    expect(limiter.active).toBe(1);
    expect(limiter.pending).toBe(2);

    const [resA, resB, resC] = await Promise.allSettled([jobA, jobB, jobC]);
    expect(peakRunning).toBe(1);
    expect(order).toEqual(["A:start", "A:end", "B:start", "C:start"]);
    expect(resA.status === "fulfilled" && resA.value).toBe("A");
    expect(resB.status).toBe("rejected");
    expect(resC.status === "fulfilled" && resC.value).toBe("C");
    expect(limiter.active).toBe(0);
    expect(limiter.pending).toBe(0);

    // Heavy overnight jobs are tagged in SCHEDULED_JOBS
    const heavyNames = new Set(SCHEDULED_JOBS.filter((j) => j.heavy).map((j) => j.name));
    for (const name of ["nightly-dreaming", "storage-orphan-gc", "memory-lifecycle", "tsvector-backfill", "daily-table-retention"]) {
      expect(heavyNames.has(name), `expected ${name} to be marked heavy`).toBe(true);
    }
  });
});
