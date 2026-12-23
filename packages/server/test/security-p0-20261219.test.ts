import { createHash } from "node:crypto";
import * as http from "node:http";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests, isTokenVersionValid } from "../src/auth/current-user";
import { createAccessToken, decodeToken } from "../src/auth/jwt";
import { hashPassword } from "../src/auth/password";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  CURRENT_SCHEMA_VERSION,
  dropRedundantIndexConcurrently,
  ensureConcurrentIndex,
  execAlterWithLockTimeout,
  execSavepoint,
  IDEMPOTENT_ALTERS,
  runAllMigrations,
} from "../src/db/migrate";
import * as rateLimit from "../src/rate-limit";
import {
  _clearWechatTicketsForTests,
  WECHAT_CHALLENGE_FAIL_MAX_PER_IP,
} from "../src/routes/auth";
import {
  buildGithubRequestHeaders,
  fetchLatestGithubRelease,
  isOfficialGithubUrl,
  resetReleaseCache,
} from "../src/routes/updates";
import { resolveServerFileAccess, serverFile } from "../src/services/device-media-cache";
import { isExplicitlyAllowedModelHost } from "../src/services/enterprise-policy";
import { sendBark } from "../src/services/notify";
import { fetchPinnedResponse, safeFetch, SsrfBlockedError } from "../src/services/safe-fetch";
import { signMediaUrl, storeImageB64 } from "../src/services/storage";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "p0-security-test-secret-0123456789abcdef";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "global-owner-collector-token-0123456789",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit:8765",
    MEMENTO_STUDIO_FILMKIT_TOKEN: "srv-filmkit-token",
    MEMENTO_ADMIN_SCOPE: "all",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    email: `u-${crypto.randomUUID().slice(0, 8)}@example.com`,
    name: "User",
    role: "viewer",
    status: "active",
    collectorToken: `ctok_${crypto.randomUUID().replaceAll("-", "")}`,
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

function makeQueueDb(
  selectResults: unknown[][],
  extra: {
    updateReturning?: unknown[][];
    insertReturning?: unknown[][];
    deleteLog?: unknown[];
    onTransaction?: (fn: (tx: Db) => Promise<unknown>) => Promise<unknown>;
  } = {},
): Db {
  let selIdx = 0;
  let updIdx = 0;
  let insIdx = 0;
  const makeSelectChain = () => {
    const result = selectResults[selIdx++] ?? [];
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
      for: () => chain,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return chain;
  };
  const dbObj = {
    select: () => makeSelectChain(),
    selectDistinct: () => makeSelectChain(),
    insert: () => ({
      values: () => {
        const ret = extra.insertReturning?.[insIdx++] ?? [{ id: crypto.randomUUID() }];
        const p = Promise.resolve(ret);
        return {
          returning: () => p,
          onConflictDoUpdate: () => p,
          onConflictDoNothing: () => p,
          then: p.then.bind(p),
          catch: p.catch.bind(p),
          finally: p.finally.bind(p),
        };
      },
    }),
    update: () => ({
      set: () => ({
        where: () => {
          const ret = extra.updateReturning?.[updIdx++] ?? [];
          const p = Promise.resolve(ret);
          return {
            returning: () => p,
            then: p.then.bind(p),
            catch: p.catch.bind(p),
            finally: p.finally.bind(p),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (cond: unknown) => {
        extra.deleteLog?.push({ table, cond });
        return Promise.resolve([]);
      },
    }),
    execute: () => Promise.resolve([]),
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => {
      if (extra.onTransaction) return (await extra.onTransaction(fn)) as T;
      return fn(dbObj as unknown as Db);
    },
  };
  return dbObj as unknown as Db;
}

describe("P0-1: RBAC privilege escalation, owner protection, token-exchange decoupling & associated fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rateLimit.resetLocalForTests();
    clearTokenVersionCacheForTests();
  });

  it("GET /api/admin/users hides owner accounts from non-owners and never leaks other users' plaintext collector_token", async () => {
    const owner = makeUser({ role: "owner", email: "owner@example.com", collectorToken: "owner-secret-token" });
    const admin = makeUser({ role: "admin", email: "admin@example.com", collectorToken: "admin-secret-token" });
    const viewer = makeUser({ role: "viewer", email: "viewer@example.com", collectorToken: "viewer-secret-token" });
    const settings = makeSettings({ MEMENTO_ADMIN_SCOPE: "all" });

    // Ordinary admin under adminScope=all: must NOT see owner account or anyone else's collector_token
    const adminToken = await createAccessToken(admin.id, admin.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const adminApp = createApp({ settings, db: makeQueueDb([[admin], [owner, admin, viewer]]), redis: () => null });
    const resAdmin = await adminApp.request("/api/admin/users", { headers: { authorization: `Bearer ${adminToken}` } });
    expect(resAdmin.status).toBe(200);
    const adminRows = (await resAdmin.json()) as Array<{ id: string; role: string; collector_token: string | null }>;
    expect(adminRows.some((r) => r.role === "owner")).toBe(false);
    expect(adminRows.find((r) => r.id === admin.id)?.collector_token).toBe("admin-secret-token");
    expect(adminRows.find((r) => r.id === viewer.id)?.collector_token).toBeNull();

    // Owner sees all accounts, but still only sees their own collector_token
    const ownerToken = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const ownerApp = createApp({ settings, db: makeQueueDb([[owner], [owner, admin, viewer]]), redis: () => null });
    const resOwner = await ownerApp.request("/api/admin/users", { headers: { authorization: `Bearer ${ownerToken}` } });
    expect(resOwner.status).toBe(200);
    const ownerRows = (await resOwner.json()) as Array<{ id: string; collector_token: string | null }>;
    expect(ownerRows).toHaveLength(3);
    expect(ownerRows.find((r) => r.id === owner.id)?.collector_token).toBe("owner-secret-token");
    expect(ownerRows.find((r) => r.id === admin.id)?.collector_token).toBeNull();
    expect(ownerRows.find((r) => r.id === viewer.id)?.collector_token).toBeNull();
  });

  it("forbids non-owner from rotating owner/other-admin collector_token and hides rotated plaintext token of other users", async () => {
    const owner = makeUser({ role: "owner" });
    const admin = makeUser({ role: "admin" });
    const otherAdmin = makeUser({ role: "admin" });
    const viewer = makeUser({ role: "viewer" });
    const settings = makeSettings();
    const adminToken = await createAccessToken(admin.id, admin.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // Admin -> owner rotate: 403
    const app1 = createApp({ settings, db: makeQueueDb([[admin], [owner]]), redis: () => null });
    const rOwner = await app1.request(`/api/admin/users/${owner.id}/rotate-collector-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(rOwner.status).toBe(403);

    // Admin -> other admin rotate: 403
    const app2 = createApp({ settings, db: makeQueueDb([[admin], [otherAdmin]]), redis: () => null });
    const rOtherAdmin = await app2.request(`/api/admin/users/${otherAdmin.id}/rotate-collector-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(rOtherAdmin.status).toBe(403);

    // Admin -> viewer rotate: 200, but collector_token is null (never leaked to admin)
    const app3 = createApp({ settings, db: makeQueueDb([[admin], [viewer]]), redis: () => null });
    const rViewer = await app3.request(`/api/admin/users/${viewer.id}/rotate-collector-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(rViewer.status).toBe(200);
    const bodyViewer = (await rViewer.json()) as { status: string; collector_token: string | null };
    expect(bodyViewer.status).toBe("rotated");
    expect(bodyViewer.collector_token).toBeNull();
  });

  it("PUT /api/admin/users/:id blocks non-owner from demoting/disabling owner and blocks demoting the last active owner", async () => {
    const owner = makeUser({ role: "owner" });
    const admin = makeUser({ role: "admin" });
    const settings = makeSettings();
    const adminToken = await createAccessToken(admin.id, admin.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const ownerToken = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // Ordinary admin trying to demote owner to viewer -> 403
    const appDemote = createApp({ settings, db: makeQueueDb([[admin], [owner]]), redis: () => null });
    const rDemote = await appDemote.request(`/api/admin/users/${owner.id}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    });
    expect(rDemote.status).toBe(403);

    // Ordinary admin trying to disable owner -> 403
    const appDisable = createApp({ settings, db: makeQueueDb([[admin], [owner]]), redis: () => null });
    const rDisable = await appDisable.request(`/api/admin/users/${owner.id}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(rDisable.status).toBe(403);

    // Even owner cannot demote the last active owner -> 400
    const appLastOwner = createApp({ settings, db: makeQueueDb([[owner], [owner], []]), redis: () => null });
    const rLast = await appLastOwner.request(`/api/admin/users/${owner.id}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    });
    expect(rLast.status).toBe(400);
  });

  it("POST /api/auth/token-exchange issues collector_exchange scoped JWT that works on /me but is blocked on /api/admin/** even after /refresh or /pair", async () => {
    const owner = makeUser({ role: "owner", collectorToken: "owner-ctok-123" });
    const settings = makeSettings();

    // 1) Exchange owner collector_token -> JWT carries scope: "collector_exchange" and tv: 1
    const exApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const exRes = await exApp.request("/api/auth/token-exchange", {
      method: "POST",
      headers: { "x-collector-token": owner.collectorToken },
    });
    expect(exRes.status).toBe(200);
    const exBody = (await exRes.json()) as { access_token: string; scope: string; role: string };
    expect(exBody.scope).toBe("collector_exchange");
    const claims = await decodeToken(exBody.access_token, SECRET);
    expect(claims.scope).toBe("collector_exchange");
    expect(claims.tv).toBe(1);

    // 2) Normal session endpoints (e.g. /api/auth/me) STILL WORK for desktop/MCP/daemon
    const meApp = createApp({ settings, db: makeQueueDb([[owner], [{ avatarUrl: null }]]), redis: () => null });
    const meRes = await meApp.request("/api/auth/me", {
      headers: { authorization: `Bearer ${exBody.access_token}` },
    });
    expect(meRes.status).toBe(200);

    // 3) ALL /api/admin/** routes REJECT collector_exchange token with 403
    for (const [method, path] of [
      ["GET", "/api/admin/users"],
      ["GET", "/api/admin/invites"],
      ["GET", "/api/admin/audit-log"],
      ["GET", "/api/admin/system-settings"],
      ["PUT", `/api/admin/users/${owner.id}`],
    ] as const) {
      const admApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
      const res = await admApp.request(path, {
        method,
        headers: { authorization: `Bearer ${exBody.access_token}`, "content-type": "application/json" },
        ...(method === "PUT" ? { body: JSON.stringify({ role: "admin" }) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }

    // 4) Laundering via /api/auth/refresh preserves collector_exchange scope
    const refApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const refRes = await refApp.request("/api/auth/refresh", {
      method: "POST",
      headers: { authorization: `Bearer ${exBody.access_token}` },
    });
    expect(refRes.status).toBe(200);
    const refBody = (await refRes.json()) as { access_token: string };
    expect((await decodeToken(refBody.access_token, SECRET)).scope).toBe("collector_exchange");
    const admAfterRefresh = await createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null }).request(
      "/api/admin/users",
      { headers: { authorization: `Bearer ${refBody.access_token}` } },
    );
    expect(admAfterRefresh.status).toBe(403);

    // 5) Laundering via /api/auth/pair/create -> /api/auth/pair/claim preserves collector_exchange scope
    const pairApp = createApp({ settings, db: makeQueueDb([[owner], [owner]]), redis: () => null });
    const createPair = await pairApp.request("/api/auth/pair/create", {
      method: "POST",
      headers: { authorization: `Bearer ${exBody.access_token}` },
    });
    expect(createPair.status).toBe(200);
    const { code } = (await createPair.json()) as { code: string };
    const claimPair = await pairApp.request("/api/auth/pair/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(claimPair.status).toBe(200);
    const claimed = (await claimPair.json()) as { access_token: string };
    expect((await decodeToken(claimed.access_token, SECRET)).scope).toBe("collector_exchange");
    const admAfterPair = await createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null }).request(
      "/api/admin/users",
      { headers: { authorization: `Bearer ${claimed.access_token}` } },
    );
    expect(admAfterPair.status).toBe(403);
  });

  it("DELETE /api/admin/users/:id runs inside a DB transaction and never deletes unrelated empty projects", async () => {
    const owner = makeUser({ role: "owner" });
    const target = makeUser({ role: "viewer" });
    const settings = makeSettings();
    const ownerToken = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    let txCalls = 0;
    const deletedTables: unknown[] = [];

    // Target user has 0 machines (and therefore 0 affectedProjectIds): projects table MUST NOT be touched!
    const db = makeQueueDb(
      [
        [owner], // currentUser
        [target], // target lookup in tx
        [], // target machines
        [], // target knowledge entities
        [], // loadAllUserConversationTurns -> askConversations
      ],
      {
        deleteLog: deletedTables,
        onTransaction: async (fn) => {
          txCalls += 1;
          return fn(db);
        },
      },
    );
    const app = createApp({ settings, db, redis: () => null });
    const res = await app.request(`/api/admin/users/${target.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; orphaned_projects_deleted: number };
    expect(body.status).toBe("deleted");
    expect(body.orphaned_projects_deleted).toBe(0);
    expect(txCalls).toBe(1);
  });

  it("GET /api/media/image/* blocks 2-segment pasted image ownership bypass for non-owners while allowing owners and signed URLs", async () => {
    const dir = join("/tmp", `memento-p0-media-${crypto.randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir, MEMENTO_ADMIN_SCOPE: "own" });
      const dataUri = `data:image/png;base64,${Buffer.from("\x89PNG-secret-pasted").toString("base64")}`;
      const storedUrl = await storeImageB64(settings, dataUri);
      // Convert to 2-segment form `/api/media/image/<h2>/<hash>.png`
      const twoSegUrl = storedUrl.replace("/api/media/image/images/", "/api/media/image/");
      const signedUrl = signMediaUrl(storedUrl, SECRET);

      const alice = makeUser({ role: "viewer" });
      const bob = makeUser({ role: "viewer" });
      const aliceToken = await createAccessToken(alice.id, alice.role, SECRET, 60, "HS256", { tokenVersion: 1 });
      const bobToken = await createAccessToken(bob.id, bob.role, SECRET, 60, "HS256", { tokenVersion: 1 });

      // Bob (attacker) has NO storage_object_refs row and NO ask_conversations row -> MUST get 403!
      const bobApp = createApp({ settings, db: makeQueueDb([[bob], [], []]), redis: () => null });
      const bobRes = await bobApp.request(twoSegUrl, { headers: { authorization: `Bearer ${bobToken}` } });
      expect(bobRes.status).toBe(403);

      // Alice (owner via storage_object_refs) -> 200!
      const aliceApp = createApp({
        settings,
        db: makeQueueDb([[alice], [{ objectKey: storedUrl.slice("/api/media/image/".length) }]]),
        redis: () => null,
      });
      const aliceRes = await aliceApp.request(twoSegUrl, { headers: { authorization: `Bearer ${aliceToken}` } });
      expect(aliceRes.status).toBe(200);
      expect(Buffer.from(await aliceRes.arrayBuffer()).toString()).toBe("\x89PNG-secret-pasted");

      // Valid HMAC signed URL works without Bearer auth -> 200!
      const signedApp = createApp({ settings, db: makeQueueDb([]), redis: () => null });
      expect((await signedApp.request(signedUrl)).status).toBe(200);

      // Non-user-scoped /api/media/video/* and /api/media/file/* keys also enforce DB ownership -> 403 for attacker
      const bobVidApp = createApp({ settings, db: makeQueueDb([[bob], []]), redis: () => null });
      expect((await bobVidApp.request("/api/media/video/unscoped-clip.mp4", { headers: { authorization: `Bearer ${bobToken}` } })).status).toBe(403);
      const bobFileApp = createApp({ settings, db: makeQueueDb([[bob], []]), redis: () => null });
      expect((await bobFileApp.request("/api/media/file/unscoped-doc.pdf", { headers: { authorization: `Bearer ${bobToken}` } })).status).toBe(403);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("POST /api/ask conversation pre-lookup scopes by both conversation_id and user_id", async () => {
    const bob = makeUser({ role: "viewer" });
    const victimConvId = crypto.randomUUID();
    const settings = makeSettings();
    const bobToken = await createAccessToken(bob.id, bob.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // Capture the `where` SQL expression passed to the 2nd select (askConversations pre-lookup).
    const whereClauses: unknown[] = [];
    let selIdx = 0;
    const selectResults: unknown[][] = [
      [bob], // 1) currentUser
      [], // 2) askConversations pre-lookup (must filter by bob.id!)
    ];
    const inspectDb = {
      select: () => {
        const idx = selIdx++;
        const res = selectResults[idx] ?? [];
        const p = Promise.resolve(res);
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (cond: unknown) => {
            whereClauses[idx] = cond;
            return chain;
          },
          orderBy: () => chain,
          limit: () => {
            if (idx >= 2) throw new Error("STOP_AFTER_PRELOOKUP");
            return p;
          },
          then: p.then.bind(p),
          catch: p.catch.bind(p),
          finally: p.finally.bind(p),
        };
        return chain;
      },
    } as unknown as Db;

    const app = createApp({ settings, db: inspectDb, redis: () => null });
    await app.request("/api/ask", {
      method: "POST",
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "hello", conversation_id: victimConvId }),
    });

    const containsNeedle = (node: unknown, needle: string, seen = new Set<unknown>()): boolean => {
      if (typeof node === "string") return node.includes(needle);
      if (!node || typeof node !== "object" || seen.has(node)) return false;
      seen.add(node);
      if (Array.isArray(node)) return node.some((x) => containsNeedle(x, needle, seen));
      const rec = node as Record<string, unknown>;
      return Object.values(rec).some((v) => containsNeedle(v, needle, seen));
    };

    expect(whereClauses[1]).toBeDefined();
    expect(containsNeedle(whereClauses[1], victimConvId)).toBe(true);
    expect(containsNeedle(whereClauses[1], bob.id)).toBe(true);
  });
});

describe("P0-2: Cross-user local server file IDOR protection (devices/auto & serverFile)", () => {
  const testTag = `p0sec-${crypto.randomUUID().slice(0, 8)}`;
  const aliceId = crypto.randomUUID();
  const bobId = crypto.randomUUID();
  const aliceConvId = crypto.randomUUID();
  const rootImages = "/tmp/memento_images";
  const rootAttachments = "/tmp/memento_attachments";
  const createdDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearTokenVersionCacheForTests();
    while (createdDirs.length) {
      const d = createdDirs.pop()!;
      await rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("resolveServerFileAccess & serverFile default-deny unscoped calls, isolate per-user & per-conversation dirs, and block symlink escapes", async () => {
    const aliceUserDir = join(rootImages, "u", aliceId);
    const bobUserDir = join(rootImages, "u", bobId);
    const aliceConvDir = join(rootImages, aliceConvId);
    const aliceAttDir = join(rootAttachments, "u", aliceId);
    createdDirs.push(aliceUserDir, bobUserDir, aliceConvDir, aliceAttDir);

    await mkdir(aliceUserDir, { recursive: true });
    await mkdir(bobUserDir, { recursive: true });
    await mkdir(aliceConvDir, { recursive: true });
    await mkdir(aliceAttDir, { recursive: true });

    const aliceImg = join(aliceUserDir, `${testTag}.png`);
    const aliceConvImg = join(aliceConvDir, "image_1.png");
    const aliceAtt = join(aliceAttDir, "secret.pdf");
    const bobSymlink = join(bobUserDir, "escape.png");
    await writeFile(aliceImg, "ALICE_PRIVATE_PNG");
    await writeFile(aliceConvImg, "ALICE_CONV_PNG");
    await writeFile(aliceAtt, "ALICE_PDF");
    await symlink(aliceImg, bobSymlink);

    // Calling serverFile without caller options defaults to DENY
    expect(await serverFile(aliceImg)).toBeNull();

    // User-scoped subdirectory isolation
    expect((await resolveServerFileAccess(aliceImg, { userId: aliceId })).status).toBe("ok");
    expect((await resolveServerFileAccess(aliceImg, { userId: bobId })).status).toBe("forbidden");
    expect((await resolveServerFileAccess(aliceAtt, { userId: aliceId })).status).toBe("ok");
    expect((await resolveServerFileAccess(aliceAtt, { userId: bobId })).status).toBe("forbidden");

    // Symlink inside Bob's folder pointing to Alice's file is caught after realpath -> forbidden!
    expect((await resolveServerFileAccess(bobSymlink, { userId: bobId })).status).toBe("forbidden");

    // Conversation-scoped subdirectory verified via DB callback
    const verifyOwner = async (cid: string, uid: string) => cid === aliceConvId && uid === aliceId;
    expect((await resolveServerFileAccess(aliceConvImg, { userId: aliceId, verifyConversationOwner: verifyOwner })).status).toBe("ok");
    expect((await resolveServerFileAccess(aliceConvImg, { userId: bobId, verifyConversationOwner: verifyOwner })).status).toBe("forbidden");
  });

  it("GET /api/devices/auto/files/stream and /locate enforce ownership and block cross-user local server files & foreign device IDs", async () => {
    const alice = makeUser({ id: aliceId, role: "viewer" });
    const bob = makeUser({ id: bobId, role: "viewer" });
    const settings = makeSettings();
    const aliceToken = await createAccessToken(alice.id, alice.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const bobToken = await createAccessToken(bob.id, bob.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    const aliceUserDir = join(rootImages, "u", alice.id);
    const aliceConvDir = join(rootImages, aliceConvId);
    createdDirs.push(aliceUserDir, aliceConvDir);
    await mkdir(aliceUserDir, { recursive: true });
    await mkdir(aliceConvDir, { recursive: true });

    const aliceUserFile = join(aliceUserDir, "own.txt");
    const aliceConvFile = join(aliceConvDir, "secret.txt");
    await writeFile(aliceUserFile, "ALICE_OWN_DATA");
    await writeFile(aliceConvFile, "ALICE_CONV_SECRET");

    // 1) Bob attacks GET /api/devices/auto/files/stream targeting Alice's u/<aliceId>/ file -> 403!
    const bobApp1 = createApp({ settings, db: makeQueueDb([[bob], []]), redis: () => null });
    const r1 = await bobApp1.request(
      `/api/devices/auto/files/stream?path=${encodeURIComponent(aliceUserFile)}`,
      { headers: { authorization: `Bearer ${bobToken}` } },
    );
    expect(r1.status).toBe(403);

    // 2) Bob attacks GET /api/devices/auto/files/stream targeting Alice's <aliceConvId>/ file -> 403!
    const bobApp2 = createApp({ settings, db: makeQueueDb([[bob], [], []]), redis: () => null });
    const r2 = await bobApp2.request(
      `/api/devices/auto/files/stream?path=${encodeURIComponent(aliceConvFile)}`,
      { headers: { authorization: `Bearer ${bobToken}` } },
    );
    expect(r2.status).toBe(403);

    // 3) Bob attacks GET /api/devices/auto/files/locate targeting Alice's <aliceConvId>/ file -> 403!
    const bobApp3 = createApp({ settings, db: makeQueueDb([[bob], [], []]), redis: () => null });
    const r3 = await bobApp3.request(
      `/api/devices/auto/files/locate?path=${encodeURIComponent(aliceConvFile)}`,
      { headers: { authorization: `Bearer ${bobToken}` } },
    );
    expect(r3.status).toBe(403);

    // 4) Alice legitimately reads her own u/<aliceId>/ file via device_id=auto -> 200!
    const aliceApp1 = createApp({ settings, db: makeQueueDb([[alice], []]), redis: () => null });
    const rAliceOwn = await aliceApp1.request(
      `/api/devices/auto/files/stream?path=${encodeURIComponent(aliceUserFile)}`,
      { headers: { authorization: `Bearer ${aliceToken}` } },
    );
    expect(rAliceOwn.status).toBe(200);
    expect(await rAliceOwn.text()).toBe("ALICE_OWN_DATA");

    // 5) Alice legitimately reads her own <aliceConvId>/ file via DB conversation ownership check -> 200!
    const aliceApp2 = createApp({
      settings,
      db: makeQueueDb([[alice], [], [{ id: aliceConvId }]]),
      redis: () => null,
    });
    const rAliceConv = await aliceApp2.request(
      `/api/devices/auto/files/stream?path=${encodeURIComponent(aliceConvFile)}`,
      { headers: { authorization: `Bearer ${aliceToken}` } },
    );
    expect(rAliceConv.status).toBe(200);
    expect(await rAliceConv.text()).toBe("ALICE_CONV_SECRET");

    // 6) Bob probes a foreign non-auto device alias -> 403 immediately, NEVER calls wsManager.requestFileStat!
    const wsStatSpy = vi.spyOn(wsManager, "requestFileStat");
    const bobForeignApp = createApp({ settings, db: makeQueueDb([[bob], [], []]), redis: () => null });
    const rForeign = await bobForeignApp.request(
      `/api/devices/victim-mac-online/files/stream?path=${encodeURIComponent("/Users/victim/.ssh/id_rsa")}`,
      { headers: { authorization: `Bearer ${bobToken}` } },
    );
    expect(rForeign.status).toBe(403);
    expect(wsStatSpy).not.toHaveBeenCalled();
  });
});

describe("P0-3: Database migration fail-loud SQLSTATE allowlist & zombie invalid index cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeMockSql(handlers: {
    unsafe?: (stmt: string) => Promise<unknown>;
    tag?: (sqlText: string, values: unknown[]) => Promise<unknown[]>;
  }): postgres.Sql {
    const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      return handlers.tag ? handlers.tag(text, values) : Promise.resolve([]);
    }) as unknown as postgres.Sql;
    (fn as unknown as Record<string, unknown>).unsafe = (stmt: string) =>
      handlers.unsafe ? handlers.unsafe(stmt) : Promise.resolve([]);
    (fn as unknown as Record<string, unknown>).begin = async (cb: (tx: postgres.Sql) => Promise<unknown>) => cb(fn);
    return fn;
  }

  it("execSavepoint & execAlterWithLockTimeout ignore only allowlisted idempotent codes and throw on 55P03/42601/42501", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const mkPgErr = (code: string, msg: string) => Object.assign(new Error(msg), { code });

    // Idempotent 42701 / 42P07 / 42710 are safely rolled back and skipped
    for (const code of ["42701", "42P07", "42710"]) {
      const calls: string[] = [];
      const tx = makeMockSql({
        unsafe: async (stmt) => {
          calls.push(stmt);
          if (stmt.includes("ALTER TABLE")) throw mkPgErr(code, "already exists");
          return [];
        },
      });
      expect(await execAlterWithLockTimeout(tx, "sp_ok", "ALTER TABLE users ADD COLUMN x INT")).toBe(false);
      expect(calls).toContain("ROLLBACK TO SAVEPOINT sp_ok");
    }

    // 42704 allowed ONLY on DROP ... IF EXISTS, NOT on ALTER TABLE
    const dropTx = makeMockSql({
      unsafe: async (stmt) => {
        if (stmt.includes("DROP INDEX")) throw mkPgErr("42704", "does not exist");
        return [];
      },
    });
    expect(await execSavepoint(dropTx, "sp_drop", "DROP INDEX IF EXISTS idx_old")).toBe(false);

    const alter42704Tx = makeMockSql({
      unsafe: async (stmt) => {
        if (stmt.includes("ALTER TABLE")) throw mkPgErr("42704", "undefined object");
        return [];
      },
    });
    await expect(execAlterWithLockTimeout(alter42704Tx, "sp_bad_obj", "ALTER TABLE users ALTER COLUMN nope SET NOT NULL")).rejects.toThrow("undefined object");

    // 55P03 lock_timeout, 42601 syntax_error, 42501 permission denied MUST throw and log structured error
    for (const code of ["55P03", "42601", "42501"]) {
      const tx = makeMockSql({
        unsafe: async (stmt) => {
          if (stmt.includes("ALTER TABLE")) throw mkPgErr(code, `fatal-${code}`);
          return [];
        },
      });
      await expect(execAlterWithLockTimeout(tx, `sp_${code}`, "ALTER TABLE users ADD COLUMN y INT")).rejects.toThrow(`fatal-${code}`);
    }

    expect(warnSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
  });

  it("ensureConcurrentIndex drops indisvalid=false zombie index before rebuild and throws on failure without recording schema_migrations", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1) Zombie invalid index is dropped before CREATE INDEX CONCURRENTLY
    const executed: string[] = [];
    const zombieSql = makeMockSql({
      tag: async (text) => {
        if (text.includes("FROM pg_index")) return [{ indisvalid: false }];
        return [];
      },
      unsafe: async (stmt) => {
        executed.push(stmt);
        return [];
      },
    });
    const idxStmt = "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_zombie_test ON users (email)";
    await ensureConcurrentIndex(zombieSql, idxStmt);
    expect(executed).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_zombie_test"',
      idxStmt,
    ]);

    // 2) Non-idempotent failure in Phase 2 aborts runAllMigrations BEFORE Phase 3 schema_migrations insert!
    let wroteSchemaMigrations = false;
    const failPhase2Sql = makeMockSql({
      tag: async (text) => {
        if (text.includes("to_regclass('public.schema_migrations')")) return [{ t: "schema_migrations" }];
        if (text.includes("SELECT version FROM schema_migrations")) return [];
        if (text.includes("to_regclass('public.users')")) return [{ t: "users" }];
        if (text.includes("FROM pg_attribute") && text.includes("format_type")) return [{ typ: "halfvec(1024)" }];
        if (text.includes("FROM pg_attribute") && text.includes("attcompression")) return [{ c: "l" }];
        if (text.includes("SELECT id::text AS id")) return [];
        if (text.includes("FROM pg_index")) return [];
        if (text.includes("INSERT INTO schema_migrations")) {
          wroteSchemaMigrations = true;
          return [];
        }
        return [];
      },
      unsafe: async (stmt) => {
        if (stmt.startsWith("CREATE UNIQUE INDEX CONCURRENTLY")) {
          throw Object.assign(new Error("could not create unique index"), { code: "23505" });
        }
        return [];
      },
    });
    await expect(runAllMigrations(failPhase2Sql)).rejects.toThrow("could not create unique index");
    expect(wroteSchemaMigrations).toBe(false);

    // 3) dropRedundantIndexConcurrently fails loudly on permission errors (42501)
    const dropFailSql = makeMockSql({
      unsafe: async () => {
        throw Object.assign(new Error("permission denied"), { code: "42501" });
      },
    });
    await expect(dropRedundantIndexConcurrently(dropFailSql, "DROP INDEX CONCURRENTLY IF EXISTS ix_x")).rejects.toThrow(
      "permission denied",
    );

    // 4) Schema version & token_version column alter present
    expect(CURRENT_SCHEMA_VERSION).toBe("20261223_018_token_usage_events_and_daily_filters");
    expect(IDEMPOTENT_ALTERS).toContain("ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1");
  });
});

describe("P0-4: SSRF defense-in-depth (studio trustedDefault, pinned IP fetch, exact allowedModelHosts)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearTokenVersionCacheForTests();
  });

  it("studio proxyJson sanitizes 4xx/5xx error bodies from untrusted custom filmkit_url across all routes", async () => {
    const settings = makeSettings();
    const user = makeUser({
      pluginSettings: {
        studio: {
          installed: true,
          enabled: true,
          config: { use_server_default: false, filmkit_url: "https://93.184.216.34" },
        },
      },
    });
    const token = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ detail: "INTERNAL_DB_SECRET_DO_NOT_LEAK" }), { status: 500 }),
    );

    // Routes like /presets & /settings previously omitted { trustedDefault }
    for (const path of ["/api/studio/presets", "/api/studio/settings"]) {
      const app = createApp({ settings, db: makeQueueDb([[user]]), redis: () => null });
      const res = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status, path).toBe(500);
      const text = await res.text();
      expect(text).not.toContain("INTERNAL_DB_SECRET_DO_NOT_LEAK");
      expect(text).toContain("上游服务暂时不可用");
    }
  });

  it("fetchPinnedResponse connects directly to the pinned IP with preserved Host header and no second DNS lookup", async () => {
    let seenHost = "";
    let seenPath = "";
    const srv = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      seenPath = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const addr = srv.address() as { port: number };
      // Non-existent domain that would fail OS DNS if Node ever attempted a second lookup
      const parsed = new URL(`http://rebind-test.invalid:${addr.port}/pinned-check?x=1`);
      const resp = await fetchPinnedResponse(parsed, ["127.0.0.1"], { method: "GET" });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: true });
      expect(seenHost).toBe(`rebind-test.invalid:${addr.port}`);
      expect(seenPath).toBe("/pinned-check?x=1");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("safeFetch and notify.sendBark block DNS rebinding / private resolutions and never globally bypass SSRF when allowedModelHosts is set", async () => {
    // 1) DNS returning mixed public + private IPs is blocked by safeFetch & sendBark
    await expect(
      safeFetch("https://rebind.example.com/api", {}, {
        allowPrivate: false,
        resolveDns: async () => ["93.184.216.34", "169.254.169.254"],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    const barkOk = await sendBark("https://rebind.example.com/my-topic", "Hi", "Body", {
      resolveDns: async () => ["127.0.0.1"],
    });
    expect(barkOk).toBe(false);

    // 2) allowedModelHosts MUST match exact hostname — non-matching private/metadata hosts are STILL blocked!
    const settingsWithAllowlist = makeSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "ollama.internal, *.corp.local" });
    expect(isExplicitlyAllowedModelHost("http://ollama.internal:11434/v1", settingsWithAllowlist)).toBe(true);
    expect(isExplicitlyAllowedModelHost("http://vllm.corp.local/v1", settingsWithAllowlist)).toBe(true);
    expect(isExplicitlyAllowedModelHost("http://169.254.169.254/latest/meta-data/", settingsWithAllowlist)).toBe(false);
    expect(isExplicitlyAllowedModelHost("http://127.0.0.1:6379", settingsWithAllowlist)).toBe(false);
    expect(isExplicitlyAllowedModelHost("http://evil-ollama.internal/v1", settingsWithAllowlist)).toBe(false);

    // Bare wildcard "*" must never unlock private hosts
    expect(isExplicitlyAllowedModelHost("http://127.0.0.1:8080", makeSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "*" }))).toBe(false);

    await expect(
      safeFetch("http://169.254.169.254/latest/meta-data/", {}, { settings: settingsWithAllowlist }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      safeFetch("http://127.0.0.1:6379/", {}, { settings: settingsWithAllowlist }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    // 3) POST /api/profile/llm/test rejects non-allowlisted private hosts even when allowedModelHosts is configured
    const llmUser = makeUser({ role: "viewer" });
    const llmToken = await createAccessToken(llmUser.id, llmUser.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const llmFetchSpy = vi.spyOn(globalThis, "fetch");
    const llmApp = createApp({ settings: settingsWithAllowlist, db: makeQueueDb([[llmUser]]), redis: () => null });
    const llmRes = await llmApp.request("/api/profile/llm/test", {
      method: "POST",
      headers: { authorization: `Bearer ${llmToken}`, "content-type": "application/json" },
      body: JSON.stringify({ base_url: "http://127.0.0.1:11434/v1", model: "qwen" }),
    });
    const llmBody = (await llmRes.json()) as { ok: boolean; error: string };
    expect(llmBody.ok).toBe(false);
    expect(llmFetchSpy).not.toHaveBeenCalled();

    // 4) DNS rebinding protection: resolveDns is called ONLY ONCE and connection never falls back to globalThis.fetch
    let dnsCalls = 0;
    const srv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("pinned-ok");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (srv.address() as { port: number }).port;
      // 1st DNS response is private -> blocked; even if 2nd would be public, 1st call already decides
      await expect(
        safeFetch(`http://flip.rebind.invalid:${port}/test`, {}, {
          allowPrivate: false,
          resolveDns: async () => {
            dnsCalls += 1;
            return dnsCalls === 1 ? ["127.0.0.1"] : ["93.184.216.34"];
          },
        }),
      ).rejects.toBeInstanceOf(SsrfBlockedError);
      expect(dnsCalls).toBe(1);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("P0-5: GitHub token stripping on mirrors, token_version revocation & WeChat challenge binding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetReleaseCache();
    rateLimit.resetLocalForTests();
    _clearWechatTicketsForTests();
    clearTokenVersionCacheForTests();
  });

  it("updates.ts strips Authorization header when falling back to third-party mirrors like mirror.ghproxy.com", async () => {
    expect(isOfficialGithubUrl("https://api.github.com/repos/ddong8/memento/releases/latest")).toBe(true);
    expect(isOfficialGithubUrl("https://mirror.ghproxy.com/https://api.github.com/repos/ddong8/memento/releases/latest")).toBe(false);
    expect(isOfficialGithubUrl("https://api.github.com.evil.com/repos/ddong8/memento/releases/latest")).toBe(false);
    expect(isOfficialGithubUrl("http://api.github.com/repos/ddong8/memento/releases/latest")).toBe(false);

    const mirrorHeaders = buildGithubRequestHeaders(
      "https://mirror.ghproxy.com/https://api.github.com/repos/ddong8/memento/releases/latest",
      "ghp_secret_token",
      "application/json",
    );
    expect(mirrorHeaders.Authorization).toBeUndefined();

    const seenCalls: Array<{ url: string; auth: string | undefined }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenCalls.push({ url, auth: hdrs.Authorization });
      if (url.startsWith("https://api.github.com/")) {
        throw new Error("github timeout");
      }
      return new Response(JSON.stringify({ tag_name: "v1.0.219", assets: [] }), { status: 200 });
    });

    const settings = makeSettings({ GITHUB_TOKEN: "ghp_super_secret_do_not_leak" });
    const rel = await fetchLatestGithubRelease(settings, true, null);
    expect(rel?.tag_name).toBe("v1.0.219");
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]!.url).toContain("https://api.github.com/");
    expect(seenCalls[0]!.auth).toBe("Bearer ghp_super_secret_do_not_leak");
    expect(seenCalls[1]!.url).toContain("https://mirror.ghproxy.com/");
    expect(seenCalls[1]!.auth).toBeUndefined();
  });

  it("token_version revokes both legacy pre-tv tokens and old tv tokens on logout, password change, and admin revoke-sessions", async () => {
    expect(isTokenVersionValid(undefined, 1)).toBe(true);
    expect(isTokenVersionValid(undefined, 2)).toBe(false);
    expect(isTokenVersionValid(1, 1)).toBe(true);
    expect(isTokenVersionValid(1, 2)).toBe(false);
    expect(isTokenVersionValid(2, 2)).toBe(true);

    const settings = makeSettings();
    const passHash = await hashPassword("OldPassword123!");
    const alice = makeUser({ role: "viewer", hashedPassword: passHash, tokenVersion: 1 });
    const legacyToken = await createAccessToken(alice.id, alice.role, SECRET, 60); // no tv claim
    const v1Token = await createAccessToken(alice.id, alice.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // Legacy & v1 tokens both work while tokenVersion === 1
    const okApp = createApp({ settings, db: makeQueueDb([[alice], [{ avatarUrl: null }]]), redis: () => null });
    expect((await okApp.request("/api/auth/me", { headers: { authorization: `Bearer ${legacyToken}` } })).status).toBe(200);

    // Logout increments token_version to 2 -> immediately revokes legacyToken AND v1Token!
    const logoutDb = makeQueueDb([[alice]], { updateReturning: [[{ tokenVersion: 2 }]] });
    const logoutApp = createApp({ settings, db: logoutDb, redis: () => null });
    const logoutRes = await logoutApp.request("/api/auth/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${v1Token}` },
    });
    expect(logoutRes.status).toBe(200);
    expect((await logoutRes.json()) as Record<string, unknown>).toEqual({ status: "logged_out", token_version: 2 });

    const aliceV2 = { ...alice, tokenVersion: 2 };
    const afterLogoutApp1 = createApp({ settings, db: makeQueueDb([[aliceV2]]), redis: () => null });
    expect((await afterLogoutApp1.request("/api/auth/me", { headers: { authorization: `Bearer ${legacyToken}` } })).status).toBe(401);
    const afterLogoutApp2 = createApp({ settings, db: makeQueueDb([[aliceV2]]), redis: () => null });
    expect((await afterLogoutApp2.request("/api/auth/me", { headers: { authorization: `Bearer ${v1Token}` } })).status).toBe(401);

    // Fresh v2 token works!
    const v2Token = await createAccessToken(alice.id, alice.role, SECRET, 60, "HS256", { tokenVersion: 2 });
    const afterLogoutOk = createApp({ settings, db: makeQueueDb([[aliceV2], [{ avatarUrl: null }]]), redis: () => null });
    expect((await afterLogoutOk.request("/api/auth/me", { headers: { authorization: `Bearer ${v2Token}` } })).status).toBe(200);

    // Password change bumps token_version to 3, returns working v3 token, and revokes v2 token!
    const pwDb = makeQueueDb(
      [[aliceV2], [{ hashedPassword: passHash, tokenVersion: 2 }]],
      { updateReturning: [[{ tokenVersion: 3 }]] },
    );
    const pwApp = createApp({ settings, db: pwDb, redis: () => null });
    const pwRes = await pwApp.request("/api/auth/me/password", {
      method: "POST",
      headers: { authorization: `Bearer ${v2Token}`, "content-type": "application/json" },
      body: JSON.stringify({ current_password: "OldPassword123!", new_password: "NewPassword456!" }),
    });
    expect(pwRes.status).toBe(200);
    const pwBody = (await pwRes.json()) as { access_token: string; token_version: number };
    expect(pwBody.token_version).toBe(3);
    expect((await decodeToken(pwBody.access_token, SECRET)).tv).toBe(3);
    // Old v2 token is immediately rejected
    const revCheck = createApp({ settings, db: makeQueueDb([[{ ...alice, tokenVersion: 3 }]]), redis: () => null });
    expect((await revCheck.request("/api/auth/me", { headers: { authorization: `Bearer ${v2Token}` } })).status).toBe(401);

    // collector_exchange token is forbidden from changing password -> 403
    const exToken = await createAccessToken(alice.id, alice.role, SECRET, 60, "HS256", {
      tokenVersion: 3,
      scope: "collector_exchange",
    });
    const exPwApp = createApp({ settings, db: makeQueueDb([[{ ...alice, tokenVersion: 3 }]]), redis: () => null });
    const exPwRes = await exPwApp.request("/api/auth/me/password", {
      method: "POST",
      headers: { authorization: `Bearer ${exToken}`, "content-type": "application/json" },
      body: JSON.stringify({ current_password: "NewPassword456!", new_password: "AnotherPassword789!" }),
    });
    expect(exPwRes.status).toBe(403);

    // Admin revoke-sessions: ordinary admin cannot revoke owner (403); owner can revoke viewer (200 -> tokenVersion bumped)
    const owner = makeUser({ role: "owner", tokenVersion: 1 });
    const admin = makeUser({ role: "admin", tokenVersion: 1 });
    const ownerTok = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const adminTok = await createAccessToken(admin.id, admin.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    const admRevokeOwner = createApp({ settings, db: makeQueueDb([[admin], [owner]]), redis: () => null });
    expect(
      (
        await admRevokeOwner.request(`/api/admin/users/${owner.id}/revoke-sessions`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminTok}` },
        })
      ).status,
    ).toBe(403);

    const ownerRevokeAlice = createApp({
      settings,
      db: makeQueueDb([[owner], [{ ...alice, tokenVersion: 3 }]], { updateReturning: [[{ tokenVersion: 4 }]] }),
      redis: () => null,
    });
    const revRes = await ownerRevokeAlice.request(`/api/admin/users/${alice.id}/revoke-sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerTok}` },
    });
    expect(revRes.status).toBe(200);
    expect((await revRes.json()) as Record<string, unknown>).toEqual({
      status: "revoked",
      user_id: alice.id,
      token_version: 4,
    });
    // Alice's v3 token is now immediately rejected via bumped floor cache / DB!
    const afterAdminRevoke = createApp({ settings, db: makeQueueDb([[{ ...alice, tokenVersion: 4 }]]), redis: () => null });
    expect((await afterAdminRevoke.request("/api/auth/me", { headers: { authorization: `Bearer ${pwBody.access_token}` } })).status).toBe(401);
  });

  it("WeChat 6-digit login ticket binds a high-entropy challenge/nonce, blocks hijacking & rate-limits bad attempts", async () => {
    const wxToken = "wx-secret-token";
    const settings = makeSettings({ MEMENTO_WECHAT_TOKEN: wxToken });
    const victim = makeUser({ role: "viewer", wechatOpenid: "ox_victim_12345" });
    const app = createApp({ settings, db: makeQueueDb([[victim]]), redis: () => null });

    // 1) Client requests ticket -> receives ticket + challenge + nonce + HttpOnly cookie
    const tRes = await app.request("/api/auth/wechat/ticket", { headers: { "x-real-ip": "198.51.100.1" } });
    expect(tRes.status).toBe(200);
    const tBody = (await tRes.json()) as { ticket: string; challenge: string; nonce: string; expires_in: number };
    expect(tBody.ticket).toMatch(/^\d{6}$/);
    expect(tBody.challenge.length).toBeGreaterThanOrEqual(24);
    expect(tBody.nonce).toBe(tBody.challenge);
    const setCookie = tRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`memento_wx_challenge=${tBody.challenge}`);
    expect(setCookie).toContain("HttpOnly");

    // 2) Victim sends 6-digit code via signed WeChat webhook -> ticket becomes success
    const ts = String(Math.floor(Date.now() / 1000));
    const wxNonce = "nonce123";
    const sig = createHash("sha1").update([wxToken, ts, wxNonce].sort().join(""), "utf8").digest("hex");
    const xml = `<xml><ToUserName><![CDATA[gh_memento]]></ToUserName><FromUserName><![CDATA[ox_victim_12345]]></FromUserName><CreateTime>${ts}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${tBody.ticket}]]></Content></xml>`;
    const whRes = await app.request(
      `/api/auth/wechat/webhook?signature=${sig}&timestamp=${ts}&nonce=${wxNonce}`,
      { method: "POST", body: xml },
    );
    expect(whRes.status).toBe(200);

    // 3) Attacker polls WITHOUT challenge or with WRONG challenge -> 403 and ticket stays intact!
    const attackerIp = { "x-real-ip": "198.51.100.99" };
    const hijackNoChallenge = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}`, { headers: attackerIp });
    expect(hijackNoChallenge.status).toBe(403);
    const hijackWrong = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}&challenge=wrong-nonce`, {
      headers: attackerIp,
    });
    expect(hijackWrong.status).toBe(403);

    // Exhaust bad challenge budget -> 429
    for (let i = 2; i < WECHAT_CHALLENGE_FAIL_MAX_PER_IP; i++) {
      const r = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}&challenge=bad-${i}`, {
        headers: attackerIp,
      });
      expect(r.status).toBe(403);
    }
    const rateBlocked = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}&challenge=bad-final`, {
      headers: attackerIp,
    });
    expect(rateBlocked.status).toBe(429);

    // 4) Victim polls with matching HttpOnly cookie (same-origin browser compat) -> 200 + JWT with tv!
    const victimRes = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}`, {
      headers: { "x-real-ip": "198.51.100.1", cookie: `memento_wx_challenge=${tBody.challenge}` },
    });
    expect(victimRes.status).toBe(200);
    const vBody = (await victimRes.json()) as { status: string; access_token?: string; user_id?: string };
    expect(vBody.status).toBe("success");
    expect(vBody.user_id).toBe(victim.id);
    expect(vBody.access_token).toBeTruthy();
    expect((await decodeToken(vBody.access_token!, SECRET)).tv).toBe(1);

    // 5) Replaying the consumed ticket returns not_found
    const replay = await app.request(`/api/auth/wechat/poll?ticket=${tBody.ticket}&challenge=${tBody.challenge}`, {
      headers: { "x-real-ip": "198.51.100.1" },
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()) as Record<string, unknown>).toEqual({ status: "not_found" });
  });
});
