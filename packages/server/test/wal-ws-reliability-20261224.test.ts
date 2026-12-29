// Unit & regression tests for Server WAL, WS & Reliability workstreams (2026-12-24):
// 1) [P0] Stale 24h `remoteTasks` routing & pod rollover / device reconnect recovery in `ws-manager.ts`
// 2) [P0] Public share endpoint lightweight projection, batched `inArray` message query, caps & `asOfIso` isolation
// 3) [P1] PostgreSQL WAL write amplification root-fix: staging thresholds, merged single UPDATE, throttled syncedAt,
//         conditional embeddingStatus, skipped staged GIN rebuild, IS DISTINCT FROM, and fillfactor=80
// 4) [P1] Dreaming varchar bounds & per-item fault isolation + `runKnowledgeRetry` TOAST-free SQL projection
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { createApp } from "../src/app";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_ALTERS } from "../src/db/migrate";
import { pgToIso } from "../src/pytime";
import * as rateLimit from "../src/rate-limit";
import {
  MAX_SHARE_MESSAGES_PER_DOC,
  MAX_SHARE_MESSAGES_TOTAL,
  SHARE_DOC_COLUMNS,
} from "../src/routes/share";
import * as aiProvider from "../src/services/ai-provider";
import { Cluster, ClusterUnavailable } from "../src/services/cluster";
import {
  MAX_WAIT_SECONDS,
  mergePending,
  pastStageThreshold,
  QUIET_SECONDS,
  resetStagingHintForTests,
  STAGE_MIN_CHARS,
} from "../src/services/content-staging";
import {
  bootstrapMemoriesFromKnowledgeGraph,
  runDreamingPipeline,
  sanitizeDreamMemoryFields,
  USER_MEMORY_CATEGORY_MAX_LEN,
  USER_MEMORY_KEY_MAX_LEN,
  USER_MEMORY_TREE_PATH_MAX_LEN,
} from "../src/services/dreaming-service";
import {
  extractKnowledgeFromDocument,
  GRAPH_HEAD_CHARS,
  GRAPH_TAIL_CHARS,
  MAX_GRAPH_CHARS,
  resolveGraphDocumentContent,
} from "../src/services/graph-service";
import {
  createIngestSideEffects,
  ingestFile,
  SYNCED_AT_THROTTLE_MS,
} from "../src/services/ingest-service";
import { runKnowledgeRetry } from "../src/services/scheduler/digest-jobs";
import { DeviceConnectionManager, type WsLike } from "../src/services/ws-manager";

const pg = new PgDialect();
const SECRET = "wal-ws-reliability-test-secret-0123456789";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const MACH_ID = "22222222-2222-4222-8222-222222222222";
const DOC_1 = "33333333-3333-4333-8333-333333333331";
const DOC_2 = "33333333-3333-4333-8333-333333333332";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-token-0123456789",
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
    hashedPassword: "dummy",
    collectorToken: "tok-owner",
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

function makeFakeWs() {
  const sent: Record<string, unknown>[] = [];
  const ws: WsLike = {
    readyState: WebSocket.OPEN,
    send(data: string, cb?: (err?: Error) => void) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
      cb?.();
    },
  };
  return { ws, sent };
}

function makeQueueDb(
  selectQueue: unknown[][] = [],
  executeQueue: unknown[][] = [],
  opts?: { onInsert?: (vals: unknown) => Promise<unknown> | unknown },
) {
  const captured = {
    selectCols: [] as (Record<string, unknown> | undefined)[],
    wheres: [] as { sql: string; params: unknown[] }[],
    limits: [] as number[],
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as { table: unknown; set: Record<string, unknown>; where?: { sql: string; params: unknown[] } }[],
    inserts: [] as unknown[],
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

  const db = {
    select: (cols?: Record<string, unknown>) => {
      captured.selectCols.push(cols);
      const rows = selectQueue[selIdx++] ?? [];
      return makeSelectChain(rows);
    },
    selectDistinct: (cols?: Record<string, unknown>) => {
      captured.selectCols.push(cols);
      const rows = selectQueue[selIdx++] ?? [];
      return makeSelectChain(rows);
    },
    execute: async (query: unknown) => {
      captured.executes.push(compileSql(query));
      return executeQueue[execIdx++] ?? [];
    },
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        const rec: { table: unknown; set: Record<string, unknown>; where?: { sql: string; params: unknown[] } } = {
          table,
          set: values,
        };
        captured.updates.push(rec);
        const chain: Record<string, unknown> = {
          where: (expr: unknown) => {
            if (expr) rec.where = compileSql(expr);
            return chain;
          },
          returning: () => Promise.resolve([]),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        captured.inserts.push(vals);
        const runInsert = async () => {
          if (opts?.onInsert) {
            const custom = await opts.onInsert(vals);
            if (custom !== undefined) return custom;
          }
          return Array.isArray(vals) ? vals : [vals];
        };
        const chain: Record<string, unknown> = {
          onConflictDoNothing: () => chain,
          onConflictDoUpdate: () => chain,
          returning: () => runInsert(),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => runInsert().then(res, rej),
        };
        return chain;
      },
    }),
    delete: () => ({
      where: (expr?: unknown) => {
        captured.deletes++;
        if (expr) captured.wheres.push(compileSql(expr));
        const chain: Record<string, unknown> = {
          returning: () => Promise.resolve([]),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(db),
  } as unknown as Db;

  return { db, captured };
}

// ============================================================================
// 1. [P0] Stale 24h `remoteTasks` routing in `ws-manager.ts`
// ============================================================================
describe("1. [P0] ws-manager stale remoteTasks eviction & replica failover", () => {
  function makeClusterMesh() {
    const owners = new Map<string, string>();
    const alivePods = new Set<string>();
    const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
    const rpcCalls: { from: string; to: string; op: string; payload: Record<string, unknown> }[] = [];

    const makePodCluster = (podId: string): Cluster => {
      alivePods.add(podId);
      return {
        podId,
        redis: null,
        on: () => {},
        onPattern: () => {},
        onStart: () => {},
        onStop: () => {},
        own: async (key: string) => {
          owners.set(key, podId);
        },
        disown: async (key: string) => {
          if (owners.get(key) === podId) owners.delete(key);
        },
        forget: () => {},
        publish: () => {},
        alive: async (pod: string) => alivePods.has(pod),
        owners: async (prefix: string) => {
          const out: Record<string, string> = {};
          for (const [k, v] of owners) if (k.startsWith(prefix)) out[k] = v;
          return out;
        },
        owner: async (key: string) => owners.get(key) ?? null,
        op: (name: string, fn: (p: Record<string, unknown>) => Promise<unknown>) => {
          handlers.set(`${podId}:${name}`, fn);
        },
        call: async (pod: string, op: string, payload: Record<string, unknown>) => {
          rpcCalls.push({ from: podId, to: pod, op, payload });
          if (!alivePods.has(pod)) {
            throw new ClusterUnavailable(`pod ${pod} is gone`);
          }
          const fn = handlers.get(`${pod}:${op}`);
          if (!fn) throw new ClusterUnavailable(`missing op ${pod}:${op}`);
          return fn(payload);
        },
      } as unknown as Cluster;
    };

    return { owners, alivePods, rpcCalls, makePodCluster };
  }

  it("delivers sendCancel & sendInput cleanly after device reconnects from pod-b to pod-c", async () => {
    const mesh = makeClusterMesh();
    const podA = new DeviceConnectionManager(mesh.makePodCluster("pod-a"));
    const podB = new DeviceConnectionManager(mesh.makePodCluster("pod-b"));
    const podC = new DeviceConnectionManager(mesh.makePodCluster("pod-c"));

    const wsB = makeFakeWs();
    await podB.register("dev-1", wsB.ws);

    // pod-a dispatches task to dev-1 on pod-b -> caches remoteTasks["task-1"] = pod-b
    expect(await podA.sendTask("dev-1", { id: "task-1", cmd: "work" })).toBe(true);
    expect(wsB.sent).toHaveLength(1);

    // Device disconnects from pod-b and reconnects to pod-c
    await podB.unregister("dev-1", wsB.ws);
    const wsC = makeFakeWs();
    await podC.register("dev-1", wsC.ws);

    // Even if pod-a still has a stale local `remote` cache pointing to pod-b, sendInput fails over to pod-c!
    (podA as unknown as { remote: Map<string, string> }).remote.set("dev-1", "pod-b");
    const okInput = await podA.sendInput("dev-1", "task-1", "new instruction", "q-1", {
      displayText: "new instruction",
      conversationId: "conv-1",
    });
    expect(okInput).toBe(true);
    expect(wsC.sent).toHaveLength(1);
    expect(wsC.sent[0]).toMatchObject({
      type: "task_input",
      task_id: "task-1",
      input: "new instruction",
      question_id: "q-1",
      display_text: "new instruction",
      conversation_id: "conv-1",
    });

    // Subsequent sendCancel goes directly to pod-c without hitting pod-b again!
    mesh.rpcCalls.length = 0;
    const okCancel = await podA.sendCancel("dev-1", "task-1");
    expect(okCancel).toBe(true);
    expect(wsC.sent).toHaveLength(2);
    expect(wsC.sent[1]).toEqual({ type: "task_cancel", task_id: "task-1" });
    expect(mesh.rpcCalls.map((c) => c.to)).toEqual(["pod-c"]);
  });

  it("evicts stale remoteTasks when cached pod dies during rollover so future cancels/inputs never stick to dead pod for 24h", async () => {
    const mesh = makeClusterMesh();
    const podA = new DeviceConnectionManager(mesh.makePodCluster("pod-a"));
    const podB = new DeviceConnectionManager(mesh.makePodCluster("pod-b"));
    const podC = new DeviceConnectionManager(mesh.makePodCluster("pod-c"));

    const wsB = makeFakeWs();
    await podB.register("dev-2", wsB.ws);
    expect(await podA.sendTask("dev-2", { id: "task-rollover" })).toBe(true);

    // Pod-b crashes / rolls over; device is temporarily offline
    mesh.alivePods.delete("pod-b");
    mesh.owners.delete("device:dev-2");

    expect(await podA.sendCancel("dev-2", "task-rollover")).toBe(false);
    // Stale entry must be deleted immediately rather than lingering for 24h
    const remoteTasksMap = (podA as unknown as { remoteTasks: Map<string, unknown> }).remoteTasks;
    expect(remoteTasksMap.has("task-rollover")).toBe(false);

    // Device later reconnects to pod-c: next cancel/input routes straight to pod-c with zero calls to dead pod-b!
    const wsC = makeFakeWs();
    await podC.register("dev-2", wsC.ws);
    mesh.rpcCalls.length = 0;

    expect(await podA.sendInput("dev-2", "task-rollover", "still alive?")).toBe(true);
    expect(await podA.sendCancel("dev-2", "task-rollover")).toBe(true);
    expect(mesh.rpcCalls.every((c) => c.to === "pod-c")).toBe(true);
    expect(wsC.sent).toEqual([
      { type: "task_input", task_id: "task-rollover", input: "still alive?" },
      { type: "task_cancel", task_id: "task-rollover" },
    ]);
  });

  it("fails over immediately on first sendCancel when cached pod is dead and device is already on pod-c", async () => {
    const mesh = makeClusterMesh();
    const podA = new DeviceConnectionManager(mesh.makePodCluster("pod-a"));
    const podB = new DeviceConnectionManager(mesh.makePodCluster("pod-b"));
    const podC = new DeviceConnectionManager(mesh.makePodCluster("pod-c"));

    const wsB = makeFakeWs();
    await podB.register("dev-3", wsB.ws);
    expect(await podA.sendTask("dev-3", { id: "task-fast-failover" })).toBe(true);

    // pod-b dies and device immediately lands on pod-c
    mesh.alivePods.delete("pod-b");
    const wsC = makeFakeWs();
    await podC.register("dev-3", wsC.ws);

    expect(await podA.sendCancel("dev-3", "task-fast-failover")).toBe(true);
    expect(wsC.sent).toEqual([{ type: "task_cancel", task_id: "task-fast-failover" }]);
  });

  it("handles device reconnecting back to originating local replica and purges stale remoteTasks entry", async () => {
    const mesh = makeClusterMesh();
    const podA = new DeviceConnectionManager(mesh.makePodCluster("pod-a"));
    const podB = new DeviceConnectionManager(mesh.makePodCluster("pod-b"));

    const wsB = makeFakeWs();
    await podB.register("dev-4", wsB.ws);
    expect(await podA.sendTask("dev-4", { id: "task-back-local" })).toBe(true);

    await podB.unregister("dev-4", wsB.ws);
    const wsA = makeFakeWs();
    await podA.register("dev-4", wsA.ws);

    expect(await podA.sendInput("dev-4", "task-back-local", "back home")).toBe(true);
    expect(await podA.sendCancel("dev-4", "task-back-local")).toBe(true);
    expect(wsA.sent).toEqual([
      { type: "task_input", task_id: "task-back-local", input: "back home" },
      { type: "task_cancel", task_id: "task-back-local" },
    ]);
    const remoteTasksMap = (podA as unknown as { remoteTasks: Map<string, unknown> }).remoteTasks;
    expect(remoteTasksMap.has("task-back-local")).toBe(false);
  });
});

// ============================================================================
// 2. [P0] Public share endpoint TOAST projection, batched inArray & asOfIso
// ============================================================================
describe("2. [P0] Public share endpoint lightweight projection, batched messages & asOfIso snapshot isolation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rateLimit.resetLocalForTests();
  });

  it("uses lightweight SHARE_DOC_COLUMNS (no content/renderedHtml/metadata/aiSummary), batches conversation_messages via inArray, and enforces asOfIso snapshot isolation", async () => {
    expect(Object.keys(SHARE_DOC_COLUMNS).sort()).toEqual([
      "createdAt",
      "id",
      "machineId",
      "projectId",
      "relativePath",
      "title",
      "toolId",
      "visibility",
    ]);
    expect("content" in SHARE_DOC_COLUMNS).toBe(false);
    expect("renderedHtml" in SHARE_DOC_COLUMNS).toBe(false);
    expect("metadata" in SHARE_DOC_COLUMNS).toBe(false);
    expect("aiSummary" in SHARE_DOC_COLUMNS).toBe(false);

    const owner = makeUser();
    const shareCreatedAt = "2026-12-20T10:00:00.000Z";
    const shareRow = {
      id: "55555555-5555-4555-8555-555555555555",
      token: "pub_multi_collected_share",
      kind: "conversation",
      targetId: `${DOC_1},${DOC_2}`,
      ownerUserId: owner.id,
      targetUserId: null,
      title: "Multi Collected Share",
      expiresAt: null,
      revokedAt: null,
      createdAt: shareCreatedAt,
    };
    const docRows = [
      {
        id: DOC_1,
        visibility: "private",
        projectId: null,
        toolId: "claude_code",
        machineId: MACH_ID,
        title: "Session One",
        relativePath: "projects/a/s1.jsonl",
        createdAt: "2026-12-20T09:00:00.000Z",
      },
      {
        id: DOC_2,
        visibility: "private",
        projectId: null,
        toolId: "codex",
        machineId: MACH_ID,
        title: "Session Two",
        relativePath: "sessions/s2.jsonl",
        createdAt: "2026-12-20T09:30:00.000Z",
      },
    ];
    const batchedMsgs = [
      {
        documentId: DOC_1,
        lineNumber: 1,
        messageType: "user",
        role: "user",
        content: "before-share question",
        metadata: {},
        timestamp: "2026-12-20T09:10:00.000Z",
        createdAt: "2026-12-20T09:10:01.000Z",
      },
      {
        documentId: DOC_1,
        lineNumber: 2,
        messageType: "assistant",
        role: "assistant",
        content: "POST-SHARE SECRET MUST NOT LEAK",
        metadata: {},
        timestamp: "2026-12-20T10:05:00.000Z",
        createdAt: "2026-12-20T10:05:01.000Z",
      },
      {
        documentId: DOC_2,
        lineNumber: 1,
        messageType: "user",
        role: "user",
        content: "null-ts pre-share msg",
        metadata: {},
        timestamp: null,
        createdAt: "2026-12-20T09:59:59.000Z",
      },
      {
        documentId: DOC_2,
        lineNumber: 2,
        messageType: "assistant",
        role: "assistant",
        content: "NULL-TS POST-SHARE SECRET MUST NOT LEAK",
        metadata: {},
        timestamp: null,
        createdAt: "2026-12-20T10:01:00.000Z",
      },
    ];

    // Select sequence:
    // 0: loadActiveShare (shareLinks)
    // 1: ownerRow (users)
    // 2: askConversations -> []
    // 3: documents (lightweight SHARE_DOC_COLUMNS!) -> docRows
    // 4: ONE single batched conversation_messages query -> batchedMsgs
    const { db, captured } = makeQueueDb([
      [shareRow],
      [owner],
      [],
      docRows,
      batchedMsgs,
    ]);
    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const res = await app.request("/api/share/public/pub_multi_collected_share/data");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      data: {
        total_conversations: number;
        conversations: Array<{ id: string; turns: Array<{ content: string }> }>;
      };
    };

    // Total SELECTs: exactly 5 (1 batched conversation_messages query, never N+1 per doc!)
    expect(captured.selectCols).toHaveLength(5);

    // Documents query (index 3) explicitly projects lightweight columns (no TOAST fields)
    const docProj = captured.selectCols[3];
    expect(docProj).toBeDefined();
    expect("content" in docProj!).toBe(false);
    expect("renderedHtml" in docProj!).toBe(false);
    expect("metadata" in docProj!).toBe(false);
    expect("aiSummary" in docProj!).toBe(false);
    expect("visibility" in docProj!).toBe(true);

    // Batched conversation_messages query uses inArray(document_id) + asOfIso filter + bounded limit
    const msgWhere = captured.wheres.find((w) => w.sql.includes('"conversation_messages"."document_id" in'));
    expect(msgWhere).toBeDefined();
    expect(msgWhere!.sql).toContain('"conversation_messages"."timestamp" <=');
    expect(msgWhere!.sql).toContain('"conversation_messages"."created_at" <=');
    expect(msgWhere!.params).toContain(pgToIso(shareCreatedAt));
    expect(captured.limits[captured.limits.length - 1]).toBeLessThanOrEqual(MAX_SHARE_MESSAGES_TOTAL);
    expect(captured.limits[captured.limits.length - 1]).toBe(Math.min(MAX_SHARE_MESSAGES_TOTAL, 2 * MAX_SHARE_MESSAGES_PER_DOC));

    // Post-share messages (both timestamped and null-timestamp) are excluded from response
    expect(body.data.total_conversations).toBe(2);
    expect(body.data.conversations[0]!.turns.map((t) => t.content)).toEqual(["before-share question"]);
    expect(body.data.conversations[1]!.turns.map((t) => t.content)).toEqual(["null-ts pre-share msg"]);
  });

  it("caps messages per document and respects explicit turnIndices filtering", async () => {
    const owner = makeUser();
    const shareCreatedAt = "2026-12-20T12:00:00.000Z";
    const shareRow = {
      id: "55555555-5555-4555-8555-555555555556",
      token: "pub_capped_turns",
      kind: "conversation",
      targetId: `${DOC_1}:0,2`,
      ownerUserId: owner.id,
      targetUserId: null,
      title: "Partial Collected Share",
      expiresAt: null,
      revokedAt: null,
      createdAt: shareCreatedAt,
    };
    const docRow = {
      id: DOC_1,
      visibility: "private",
      projectId: null,
      toolId: "claude_code",
      machineId: MACH_ID,
      title: "Big Session",
      relativePath: "projects/a/big.jsonl",
      createdAt: "2026-12-20T09:00:00.000Z",
    };
    const excessMsgs = Array.from({ length: MAX_SHARE_MESSAGES_PER_DOC + 40 }, (_, i) => ({
      documentId: DOC_1,
      lineNumber: i + 1,
      messageType: i % 2 === 0 ? "user" : "assistant",
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
      metadata: {},
      timestamp: "2026-12-20T10:00:00.000Z",
      createdAt: "2026-12-20T10:00:00.000Z",
    }));

    const { db } = makeQueueDb([[shareRow], [owner], [], [docRow], excessMsgs]);
    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const res = await app.request("/api/share/public/pub_capped_turns/data");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { conversations: Array<{ total_original_messages: number; turns: Array<{ index: number; content: string }> }> };
    };
    const conv = body.data.conversations[0]!;
    expect(conv.total_original_messages).toBe(MAX_SHARE_MESSAGES_PER_DOC);
    expect(conv.turns.map((t) => [t.index, t.content])).toEqual([
      [0, "msg-0"],
      [2, "msg-2"],
    ]);
  });
});

// ============================================================================
// 3. [P1] PostgreSQL WAL write amplification root-fix
// ============================================================================
describe("3. [P1] PostgreSQL WAL write amplification root-fix (staging, ingest, migrate)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetStagingHintForTests();
  });

  it("sets WAL-friendly staging thresholds (16KB / 1h / 6h) and updates syncedAt + IS DISTINCT FROM document_search in mergePending", async () => {
    expect(STAGE_MIN_CHARS).toBe(16_384);
    expect(QUIET_SECONDS).toBe(3600);
    expect(MAX_WAIT_SECONDS).toBe(21_600);
    expect(SYNCED_AT_THROTTLE_MS).toBe(60_000);
    expect(pastStageThreshold("a".repeat(16_383))).toBe(false);
    expect(pastStageThreshold("a".repeat(16_384))).toBe(true);

    // mergePending:
    // execute[0]: SELECT id ... FOR UPDATE SKIP LOCKED -> [{ id: DOC_1 }]
    // select[0]: pendingSizes -> [{ id: 1n, len: 20 }]
    // select[1]: char_length + title -> [{ len: 18000, title: "Merged Chat" }]
    // select[2]: fetcher(ids) -> [{ id: 1n, content: "delta line" }]
    // update[0]: UPDATE documents SET content = ..., syncedAt = nowIso
    // select[3]: substr(content, 1, MAX_INPUT_CHARS) -> [{ body: "merged text body" }]
    // execute[1]: INSERT INTO document_search ... WHERE document_search.content_tsv IS DISTINCT FROM EXCLUDED.content_tsv
    // delete[0]: DELETE FROM document_pending_deltas
    const { db, captured } = makeQueueDb(
      [
        [{ id: 1n, len: 20 }],
        [{ len: 18_000, title: "Merged Chat" }],
        [{ id: 1n, content: "delta line" }],
        [{ body: "merged text body" }],
      ],
      [[{ id: DOC_1 }], []],
    );
    const merged = await mergePending(db, DOC_1, null);
    expect(merged).toBe(1);
    expect(captured.updates).toHaveLength(1);
    expect(captured.updates[0]!.set.syncedAt).toBeTypeOf("string");
    expect(captured.executes).toHaveLength(2);
    expect(captured.executes[1]!.sql).toContain("INSERT INTO document_search");
    expect(captured.executes[1]!.sql).toContain("WHERE document_search.content_tsv IS DISTINCT FROM EXCLUDED.content_tsv");
    expect(captured.deletes).toBe(1);
  });

  it("merges patch + postDocPatch into ONE UPDATE documents, throttles syncedAt (<60s), skips redundant embeddingStatus & skips GIN rebuild on staged conversation delta", async () => {
    const recentSyncedAt = new Date(Date.now() - 10_000).toISOString();
    const deltaLine = JSON.stringify({
      type: "user",
      uuid: "u-1",
      timestamp: "2026-12-24T00:00:00.000Z",
      message: { content: "请帮我修复 WAL 写放大" },
    });
    const fx = createIngestSideEffects();
    // Select sequence:
    // 0: syncState -> []
    // 1: ensureTool -> [{ id: "claude_code" }]
    // 2: fallback project lookup by session_id -> []
    // 3: existing doc (with embeddingStatus: "pending", syncedAt 10s ago, junk title)
    // 4: bootstrap local staged hint -> []
    // 5: shouldStage -> [{ pastThreshold: true, hasPending: false }]
    // 6: updateSyncState -> []
    // Execute sequence:
    // 0: storeSlice top line_number -> [{ line_number: 5 }]
    // 1: recentDialogueKeys -> []
    const { db, captured } = makeQueueDb(
      [
        [],
        [{ id: "claude_code", displayName: "Claude Code" }],
        [],
        [
          {
            id: DOC_1,
            toolId: "claude_code",
            projectId: null,
            machineId: MACH_ID,
            category: "conversation",
            title: "untitled",
            metadata: {},
            needsReview: false,
            embeddingStatus: "pending",
            sourceModifiedAt: "2026-12-23T23:00:00.000Z",
            syncedAt: recentSyncedAt,
          },
        ],
        [],
        [{ pastThreshold: true, hasPending: false }],
        [],
      ],
      [[{ line_number: 5 }], []],
    );

    const res = await ingestFile({
      db,
      redis: null,
      toolId: "claude_code",
      category: "conversation",
      contentType: "jsonl",
      relativePath: "conv/big.jsonl",
      content: deltaLine,
      contentHash: "hash-staged-1",
      fileSize: 25_000,
      mode: "delta",
      offset: 24_800,
      metadata: { session_id: "sess-wal-1" },
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fx,
    });

    expect(res.title).toBe("请帮我修复 WAL 写放大");
    // ONE single UPDATE documents (merged patch + postDocPatch!)
    expect(captured.updates).toHaveLength(1);
    const setObj = captured.updates[0]!.set;
    expect(setObj.contentHash).toBe("hash-staged-1");
    expect(setObj.title).toBe("请帮我修复 WAL 写放大");
    expect(setObj.sourceModifiedAt).toBe("2026-12-24T00:00:00.000Z");
    // Throttled syncedAt (< 60s) & unchanged embeddingStatus ("pending") omitted for HOT update eligibility
    expect("syncedAt" in setObj).toBe(false);
    expect("embeddingStatus" in setObj).toBe(false);
    expect("content" in setObj).toBe(false);
    // Zero synchronous document_search GIN rebuilds for staged conversation deltas!
    expect(captured.executes.some((e) => e.sql.includes("INSERT INTO document_search"))).toBe(false);
  });

  it("updates syncedAt (>60s gap) and embeddingStatus (when not pending) in ONE UPDATE, and writes document_search with IS DISTINCT FROM on new/non-staged docs", async () => {
    const oldSyncedAt = new Date(Date.now() - 120_000).toISOString();
    const fxStagedOld = createIngestSideEffects();
    const stagedOld = makeQueueDb(
      [
        [],
        [{ id: "claude_code", displayName: "Claude Code" }],
        [
          {
            id: DOC_1,
            toolId: "claude_code",
            projectId: null,
            machineId: MACH_ID,
            category: "conversation",
            title: "My Session",
            metadata: {},
            needsReview: false,
            embeddingStatus: "done",
            sourceModifiedAt: oldSyncedAt,
            syncedAt: oldSyncedAt,
          },
        ],
        [],
        [{ pastThreshold: true, hasPending: false }],
        [],
      ],
      [],
    );
    await ingestFile({
      db: stagedOld.db,
      redis: null,
      toolId: "claude_code",
      category: "conversation",
      contentType: "markdown",
      relativePath: "conv/big2.md",
      content: "more conversation",
      contentHash: "hash-staged-2",
      fileSize: 25_000,
      mode: "delta",
      offset: 24_900,
      metadata: {},
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fxStagedOld,
    });
    expect(stagedOld.captured.updates).toHaveLength(1);
    expect(stagedOld.captured.updates[0]!.set.syncedAt).toBeTypeOf("string");
    expect(stagedOld.captured.updates[0]!.set.embeddingStatus).toBe("pending");
    expect(stagedOld.captured.executes.some((e) => e.sql.includes("INSERT INTO document_search"))).toBe(false);

    // Newly created document DOES write document_search synchronously with IS DISTINCT FROM guard
    const fxNew = createIngestSideEffects();
    const createdDoc = makeQueueDb([[], [{ id: "claude_code", displayName: "Claude Code" }], [], []], []);
    await ingestFile({
      db: createdDoc.db,
      redis: null,
      toolId: "claude_code",
      category: "note",
      contentType: "markdown",
      relativePath: "notes/fresh.md",
      content: "fresh searchable note content",
      contentHash: "hash-fresh",
      fileSize: 29,
      mode: "full",
      offset: 0,
      metadata: {},
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fxNew,
    });
    const searchSql = createdDoc.captured.executes.find((e) => e.sql.includes("INSERT INTO document_search"));
    expect(searchSql).toBeDefined();
    expect(searchSql!.sql).toContain("WHERE document_search.content_tsv IS DISTINCT FROM EXCLUDED.content_tsv");
  });

  it("declares fillfactor = 80 on documents & document_search in migrate.ts and schema.sql", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");
    expect(IDEMPOTENT_ALTERS).toContain("ALTER TABLE documents SET (fillfactor = 80)");
    expect(IDEMPOTENT_ALTERS).toContain("ALTER TABLE document_search SET (fillfactor = 80)");

    const schemaSql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toMatch(/CREATE TABLE public\.document_search\s*\([\s\S]*?\)\s*WITH \(fillfactor='80'\);/);
    expect(schemaSql).toMatch(/CREATE TABLE public\.documents\s*\([\s\S]*?\)\s*WITH \(fillfactor='80'\);/);
  });
});

// ============================================================================
// 4. [P1] Dreaming varchar bounds & runKnowledgeRetry TOAST-free projection
// ============================================================================
describe("4. [P1] Dreaming varchar clamping, fault isolation & runKnowledgeRetry TOAST projection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clamps category <= 50, key <= 120, tree_path <= 255 and strips NUL bytes", () => {
    const out = sanitizeDreamMemoryFields({
      category: `  ${"c".repeat(80)}\u0000  `,
      key: `  ${"My Very Long Key ".repeat(15)}\u0000  `,
      treePath: `/${"segment/".repeat(50)}\u0000`,
    });
    expect(out.category.length).toBe(USER_MEMORY_CATEGORY_MAX_LEN);
    expect(out.key.length).toBe(USER_MEMORY_KEY_MAX_LEN);
    expect(out.treePath.length).toBe(USER_MEMORY_TREE_PATH_MAX_LEN);
    expect(out.key).not.toContain(" ");
    expect(out.key).not.toContain("\u0000");

    const fallback = sanitizeDreamMemoryFields({ category: "   ", key: "", treePath: null });
    expect(fallback).toEqual({ category: "general", key: "note", treePath: "/general/note" });
  });

  it("runDreamingPipeline & bootstrapMemoriesFromKnowledgeGraph clamp fields and isolate per-item DB failures", async () => {
    const user = makeUser();
    vi.spyOn(aiProvider, "getAiProviders").mockReturnValue([
      { name: "mock", baseUrl: "http://mock", apiKey: "k", model: "m", timeout: 5 },
    ] as unknown as ReturnType<typeof aiProvider.getAiProviders>);

    vi.spyOn(aiProvider, "callPlainChat").mockResolvedValueOnce(
      JSON.stringify({
        light_sleep_notes: "light",
        rem_reflections: "rem",
        deep_consolidations: "deep",
        promoted_memories: [
          {
            category: "x".repeat(90),
            key: "long key ".repeat(30),
            tree_path: `/${"deep/".repeat(80)}`,
            content: "first clamped memory",
            confidence: 0.95,
          },
          {
            category: "rule",
            key: "boom_row",
            tree_path: "/rule/boom",
            content: "triggers simulated db error",
            confidence: 0.95,
          },
          {
            category: "rule",
            key: "surviving_row",
            tree_path: "/rule/surviving",
            content: "third memory still saved",
            confidence: 0.92,
          },
        ],
        discovered_relations: [],
        discovered_scenarios: [],
      }),
    );

    const insertedMemories: Record<string, unknown>[] = [];
    const { db } = makeQueueDb(
      [
        [{ id: "d1", summaryDate: "2026-12-24", title: "Daily", summary: "Did work" }], // dailySummaries
        [], // fetchAskUserTurnsSince -> askConversations
        [], // fetchUserVoiceRows -> machines
        [], // windowEnts -> knowledgeEntities
        [], // existingMems -> userMemories
        [], // item 1 existing check
        [], // item 2 existing check
        [], // item 3 existing check
      ],
      [
        [], // extractCanonicalProjects docProjects
        [], // extractCanonicalProjects keProjects
        [], // windowDocs
        [{ ok: false }], // deduplicateAndMergeEntities advisory lock
      ],
      {
        onInsert: (vals) => {
          const rec = vals as Record<string, unknown>;
          if (rec && "key" in rec && "treePath" in rec) {
            if (rec.key === "boom_row") {
              throw new Error("simulated malformed row constraint error");
            }
            insertedMemories.push(rec);
          }
          if (rec && "dreamDate" in rec) {
            return [{ ...rec }];
          }
          return [rec];
        },
      },
    );

    const journal = await runDreamingPipeline(db, makeSettings(), null, user as never, { daysBack: 1 });
    expect(journal).not.toBeNull();
    expect((journal!.stageMetrics as Record<string, unknown>).promoted_count).toBe(2);
    expect(insertedMemories).toHaveLength(2);
    expect(String(insertedMemories[0]!.category).length).toBeLessThanOrEqual(50);
    expect(String(insertedMemories[0]!.key).length).toBeLessThanOrEqual(120);
    expect(String(insertedMemories[0]!.treePath).length).toBeLessThanOrEqual(255);
    expect(insertedMemories[1]!.key).toBe("surviving_row");

    // Also verify bootstrapMemoriesFromKnowledgeGraph clamps & isolates per-item errors
    vi.spyOn(aiProvider, "callPlainChat").mockResolvedValueOnce(
      JSON.stringify({
        summary: "bootstrapped",
        memories: [
          {
            category: "p".repeat(75),
            key: "boot_key_".repeat(25),
            tree_path: `/boot/${"p".repeat(300)}`,
            content: "boot memory 1",
            confidence: 0.91,
          },
          {
            category: "rule",
            key: "boot_fail",
            content: "fail me",
            confidence: 0.9,
          },
          {
            category: "rule",
            key: "boot_ok",
            content: "survive me",
            confidence: 0.9,
          },
        ],
      }),
    );

    const bootInserted: Record<string, unknown>[] = [];
    const boot = makeQueueDb(
      [[], [], []], // existing checks for 3 items
      [
        [{ slug: "memento", title: "Memento", cnt: 10 }], // docProjects
        [], // keProjects
        [], // techs
        [], // obs
      ],
      {
        onInsert: (vals) => {
          const rec = vals as Record<string, unknown>;
          if (rec && "key" in rec && "treePath" in rec) {
            if (rec.key === "boot_fail") throw new Error("simulated bootstrap write error");
            bootInserted.push(rec);
          }
          return [{ id: "j-boot", ...rec }];
        },
      },
    );
    const bootRes = await bootstrapMemoriesFromKnowledgeGraph(boot.db, makeSettings(), null, user as never);
    expect(bootRes.promoted_count).toBe(2);
    expect(bootInserted).toHaveLength(2);
    expect(String(bootInserted[0]!.category).length).toBeLessThanOrEqual(50);
    expect(String(bootInserted[0]!.key).length).toBeLessThanOrEqual(120);
    expect(String(bootInserted[0]!.treePath).length).toBeLessThanOrEqual(255);
    expect(bootInserted[1]!.key).toBe("boot_ok");
  });

  it("runKnowledgeRetry projects char_length/left/right instead of full TOAST documents.content and matches full-content MD5 hash parity", async () => {
    // 1) Pure parity check: resolveGraphDocumentContent produces identical hash seed & fallback body
    const hugeConv = `${"H".repeat(2500)}${"M".repeat(50_000)}${"T".repeat(2500)}`;
    const fromFullConv = resolveGraphDocumentContent({ content: hugeConv });
    const fromProjConv = resolveGraphDocumentContent({
      contentLen: hugeConv.length,
      contentHead: hugeConv.slice(0, 2000),
      contentTail: hugeConv.slice(-2000),
    });
    expect(fromProjConv.length).toBe(fromFullConv.length);
    expect(fromProjConv.hashHead).toBe(fromFullConv.hashHead);
    expect(fromProjConv.hashTail).toBe(fromFullConv.hashTail);

    const hugeNote = `${"A".repeat(GRAPH_HEAD_CHARS)}${"B".repeat(20_000)}${"C".repeat(GRAPH_TAIL_CHARS)}`;
    const fromFullNote = resolveGraphDocumentContent({ content: hugeNote });
    const fromProjNote = resolveGraphDocumentContent({
      contentLen: hugeNote.length,
      contentHead: hugeNote.slice(0, GRAPH_HEAD_CHARS),
      contentTail: hugeNote.slice(-GRAPH_TAIL_CHARS),
    });
    expect(fromProjNote).toEqual(fromFullNote);

    const shortNote = "S".repeat(500);
    expect(
      resolveGraphDocumentContent({
        contentLen: shortNote.length,
        contentHead: shortNote,
        contentTail: null,
      }),
    ).toEqual(resolveGraphDocumentContent({ content: shortNote }));
    expect(MAX_GRAPH_CHARS).toBe(12_000);

    // 2) Verify runKnowledgeRetry SQL projection skips full TOAST `documents.content` and `renderedHtml`
    const expectedHash = createHash("md5")
      .update(`${hugeConv.length}:${hugeConv.slice(0, 2000)}:${hugeConv.slice(-2000)}`, "utf8")
      .digest("hex");

    const { db, captured } = makeQueueDb([
      [
        {
          id: DOC_1,
          category: "conversation",
          metadata: { _graph_hash: expectedHash },
          machineId: MACH_ID,
          knowledgeAttempts: 0,
          sourceModifiedAt: "2026-12-24T00:00:00.000Z",
          syncedAt: "2026-12-24T00:00:00.000Z",
          contentLen: hugeConv.length,
          contentHead: hugeConv.slice(0, 2000),
          contentTail: hugeConv.slice(-2000),
        },
      ],
      [{ id: "obs-existing-1" }], // existingObs -> hash matches -> marks knowledgeStatus: "ok" without LLM!
    ]);

    const retryRes = await runKnowledgeRetry({ db, settings: makeSettings(), redis: () => null });
    expect(retryRes).toEqual({ scanned: 1, retried: 1, recovered: 0 });

    const selectProj = captured.selectCols[0]!;
    expect("content" in selectProj).toBe(false);
    expect("renderedHtml" in selectProj).toBe(false);
    const lenSql = compileSql(selectProj.contentLen).sql;
    const headSql = compileSql(selectProj.contentHead).sql;
    const tailSql = compileSql(selectProj.contentTail).sql;
    expect(lenSql).toContain("char_length(");
    expect(headSql).toContain("left(");
    expect(headSql).toContain("2000");
    expect(tailSql).toContain("right(");
    expect(tailSql).toContain("2000");

    // Hash matched using projected slices -> marked ok without calling LLM
    expect(captured.updates).toHaveLength(1);
    expect(captured.updates[0]!.set).toEqual({ knowledgeStatus: "ok" });

    // Short projected doc (< 200 chars) is marked skipped
    const shortDb = makeQueueDb([]);
    const skipped = await extractKnowledgeFromDocument(
      shortDb.db,
      makeSettings(),
      null,
      {
        id: DOC_2,
        category: "conversation",
        metadata: {},
        machineId: MACH_ID,
        knowledgeAttempts: 0,
        sourceModifiedAt: null,
        syncedAt: "2026-12-24T00:00:00.000Z",
        contentLen: 50,
        contentHead: "short",
        contentTail: "short",
      },
      USER_ID,
    );
    expect(skipped).toBe(0);
    expect(shortDb.captured.updates[0]!.set).toEqual({ knowledgeStatus: "skipped" });
  });
});
