import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import type { UserRow } from "../src/auth/current-user";
import { l1ClearForTests } from "../src/cache";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { canViewDocument } from "../src/services/permissions";

const SECRET = "perm-tools-secret-0123456789abcdef";

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "viewer@example.com",
    name: "Viewer",
    avatarUrl: null,
    hashedPassword: null,
    role: "viewer",
    status: "active",
    collectorToken: "tok-viewer",
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeQueueDb(results: unknown[][]): Db {
  let idx = 0;
  const nextChain = () => {
    const res = results[idx++] ?? [];
    const p = Promise.resolve(res);
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => p,
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
    };
    return chain;
  };
  return {
    select: () => nextChain(),
  } as unknown as Db;
}

describe("services/permissions: canViewDocument", () => {
  const prodSettings = { debug: false, secretKey: SECRET };

  it("allows public documents even for anonymous callers", async () => {
    const db = makeQueueDb([]);
    expect(await canViewDocument(db, prodSettings, null, { visibility: "public", projectId: "p1", toolId: "claude_code" })).toBe(true);
  });

  it("allows private documents in debug mode or when secretKey is unset/default", async () => {
    const db = makeQueueDb([]);
    const doc = { visibility: "private", projectId: "p1", toolId: "claude_code" };
    expect(await canViewDocument(db, { debug: true, secretKey: SECRET }, null, doc)).toBe(true);
    expect(await canViewDocument(db, { debug: false, secretKey: "change-me-in-production" }, null, doc)).toBe(true);
    expect(await canViewDocument(db, { debug: false, secretKey: "" }, null, doc)).toBe(true);
  });

  it("denies anonymous callers and allows owner/admin for private documents in production", async () => {
    const db = makeQueueDb([]);
    const doc = { visibility: "private", projectId: "p1", toolId: "claude_code" };
    expect(await canViewDocument(db, prodSettings, null, doc)).toBe(false);
    expect(await canViewDocument(db, prodSettings, makeUser({ role: "owner" }), doc)).toBe(true);
    expect(await canViewDocument(db, prodSettings, makeUser({ role: "admin" }), doc)).toBe(true);
  });

  it("checks permissions table for viewer users with and without projectId", async () => {
    const viewer = makeUser({ role: "viewer" });
    const withProject = { visibility: "private", projectId: "p1", toolId: "claude_code" };
    const withoutProject = { visibility: "private", projectId: null, toolId: "codex" };

    expect(await canViewDocument(makeQueueDb([[{ id: "perm-1" }]]), prodSettings, viewer, withProject)).toBe(true);
    expect(await canViewDocument(makeQueueDb([[]]), prodSettings, viewer, withProject)).toBe(false);

    expect(await canViewDocument(makeQueueDb([[{ id: "perm-2" }]]), prodSettings, viewer, withoutProject)).toBe(true);
    expect(await canViewDocument(makeQueueDb([[]]), prodSettings, viewer, withoutProject)).toBe(false);
  });
});

describe("routes/tools: /api/tools/* and /api/public/stats", () => {
  const settings = loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "collector-secret-0123456789abcdef",
    MEMENTO_REDIS_URL: "none",
  });

  it("GET /api/tools returns all tools for admin/owner and caches results", async () => {
    l1ClearForTests();
    const owner = makeUser({ role: "owner" });
    const toolRows = [
      { id: "claude_code", displayName: "Claude Code", icon: "claude", totalFiles: 12, totalSizeBytes: 4096, lastSyncAt: "2026-12-08T00:00:00Z" },
    ];
    const catRows = [
      { tool: "claude_code", category: "conversation", n: 10 },
      { tool: "claude_code", category: "plan", n: 2 },
    ];
    // 1) currentUser -> [owner], 2) tools list -> toolRows, 3) document categories -> catRows
    const db = makeQueueDb([[owner], toolRows, catRows]);
    const app = createApp({ settings, db, redis: () => null });
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);

    const r1 = await app.request("/api/tools", { headers: { authorization: `Bearer ${token}` } });
    expect(r1.status).toBe(200);
    const body = (await r1.json()) as { id: string; total_files: number; display_name: string; categories: Record<string, number> }[];
    expect(body).toEqual([
      {
        id: "claude_code",
        display_name: "Claude Code",
        icon: "claude",
        total_files: 12,
        total_size_bytes: 4096,
        last_sync_at: "2026-12-08T00:00:00+00:00",
        categories: { conversation: 10, plan: 2 },
      },
    ]);
  });

  it("GET /api/tools/:toolId returns fallback display_name for unknown tools and category breakdown for known tools", async () => {
    const owner = makeUser({ role: "owner" });
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);

    // Unknown tool in DB -> fallback display name
    const appFallback = createApp({ settings, db: makeQueueDb([[owner], []]), redis: () => null });
    const rMissing = await appFallback.request("/api/tools/codex", { headers: { authorization: `Bearer ${token}` } });
    expect(rMissing.status).toBe(200);
    expect(await rMissing.json()).toEqual({
      id: "codex",
      display_name: "Codex",
      total_files: 0,
      total_size_bytes: 0,
      last_sync_at: null,
      categories: {},
    });

    // Known tool -> category counts
    const toolRow = { id: "claude_code", displayName: "Claude Code", icon: null, totalFiles: 5, totalSizeBytes: 1024, lastSyncAt: null };
    const catRows = [
      { category: "conversation", n: 3 },
      { category: "memory", n: 2 },
    ];
    const appKnown = createApp({ settings, db: makeQueueDb([[owner], [toolRow], catRows]), redis: () => null });
    const rKnown = await appKnown.request("/api/tools/claude_code", { headers: { authorization: `Bearer ${token}` } });
    expect(rKnown.status).toBe(200);
    expect(await rKnown.json()).toEqual({
      id: "claude_code",
      display_name: "Claude Code",
      total_files: 5,
      total_size_bytes: 1024,
      last_sync_at: null,
      categories: { conversation: 3, memory: 2 },
    });
  });

  it("GET /api/tools/:toolId/files maps machine names and serializes document metadata", async () => {
    const owner = makeUser({ role: "owner" });
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const machineId = "77777777-7777-4777-8777-777777777777";
    const docs = [
      {
        id: "88888888-8888-4888-8888-888888888888",
        relativePath: "sessions/a.jsonl",
        category: "conversation",
        contentType: "jsonl",
        title: "Session A",
        fileSizeBytes: 512,
        syncedAt: "2026-12-08T01:02:03Z",
        sourceModifiedAt: "2026-11-30T10:20:30Z",
        aiSummary: "Summary A",
        machineId,
      },
    ];
    const db = makeQueueDb([[owner], docs, [{ id: machineId, name: "MacBook-Pro" }]]);
    const app = createApp({ settings, db, redis: () => null });

    const r = await app.request("/api/tools/claude_code/files?limit=10&offset=0", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([
      {
        id: "88888888-8888-4888-8888-888888888888",
        relative_path: "sessions/a.jsonl",
        category: "conversation",
        content_type: "jsonl",
        title: "Session A",
        file_size_bytes: 512,
        synced_at: "2026-12-08T01:02:03+00:00",
        happened_at: "2026-11-30T10:20:30+00:00",
        ai_summary: "Summary A",
        device_name: "MacBook-Pro",
      },
    ]);
  });

  it("GET /api/public/stats returns aggregated document/message/device/tool counts", async () => {
    const db = makeQueueDb([[{ totalDocs: 100, totalTools: 5 }], [{ n: 2500 }], [{ n: 3 }]]);
    const app = createApp({ settings, db, redis: () => null });
    const r = await app.request("/api/public/stats");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      total_documents: 100,
      total_messages: 2500,
      total_devices: 3,
      total_tools: 5,
    });
  });
});
