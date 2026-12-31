import { createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import type Redis from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests } from "../src/auth/current-user";
import { createAccessToken, createScopedTicket } from "../src/auth/jwt";
import { buildRemoteDesktopIceServers, loadSettings, type Settings } from "../src/config";
import type { Deps } from "../src/context";
import type { Db } from "../src/db/client";
import * as rateLimit from "../src/rate-limit";
import { handleDeviceWsConnection } from "../src/routes/tasks";
import { Cluster } from "../src/services/cluster";
import { clearDeviceReportsForTests } from "../src/services/device-reports";
import {
  RD_ICE_BUFFER_MAX,
  RD_ICE_BUFFER_TTL_MS,
  RD_SESSION_KEY_PREFIX,
  RemoteDesktopService,
  remoteDesktopService,
  resetCloudflareTurnCacheForTests,
  resolveRemoteDesktopIceServers,
} from "../src/services/remote-desktop-service";
import { invalidateUserMachineIdsCache } from "../src/services/visibility";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "rd-test-secret-key-at-least-32-chars-long!!";
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const MACHINE_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MACHINE_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "rd-global-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_REMOTE_EXEC: "1",
    MEMENTO_TURN_URLS: "turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp",
    MEMENTO_TURN_SECRET: "super-secret-coturn-hmac-key",
    MEMENTO_TURN_TTL_SEC: "3600",
    ...extra,
  });
}

function makeUser(overrides: Partial<{ id: string; email: string; name: string; role: string; collectorToken: string }> = {}) {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? ALICE_ID,
    email: overrides.email ?? "alice@example.com",
    name: overrides.name ?? "Alice",
    role: overrides.role ?? "viewer",
    status: "active",
    collectorToken: overrides.collectorToken ?? "col-alice",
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
  };
}

function makeMachine(
  overrides: Partial<{ id: string; name: string; collectorTokenHash: string; userId: string; remoteExecKey: string }> = {},
) {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? MACHINE_A_ID,
    name: overrides.name ?? "Alice-Mac (Darwin)",
    collectorTokenHash: overrides.collectorTokenHash ?? "dev-alice-mac",
    collectorVersion: "1.0.300",
    remoteExecKey: overrides.remoteExecKey ?? "exec-key-alice",
    userId: overrides.userId ?? ALICE_ID,
    lastHeartbeat: now,
    createdAt: now,
    mergedInto: null,
    isArchived: false,
    archivedAt: null,
    profileStatus: {},
    collectStatus: {},
  };
}

interface MockDbHarness {
  db: Db;
  auditInserts: Record<string, unknown>[];
}

function makeStatefulMockDb(
  usersList: ReturnType<typeof makeUser>[],
  machinesList: ReturnType<typeof makeMachine>[],
): MockDbHarness {
  const auditInserts: Record<string, unknown>[] = [];
  const usersById = new Map(usersList.map((u) => [u.id, u]));

  const makeSelectChain = (rows: unknown[]) => {
    const promise = Promise.resolve(rows);
    const chain: Record<string, unknown> = {
      from: (tbl: unknown) => {
        // Distinguish users vs machines queries cleanly by table symbol/name
        const symName = String((tbl as Record<symbol, unknown>)?.[Symbol.for("drizzle:Name")] ?? "");
        if (symName === "users") return makeSelectChain(usersList);
        if (symName === "machines") return makeSelectChain(machinesList);
        return makeSelectChain([]);
      },
      where: (expr: unknown) => {
        // Inspect serialized parameters in Drizzle SQL chunks to pick matching user/machine
        const params = extractDrizzleParams(expr);
        if (rows === usersList) {
          const matchedUser = params.map((p) => usersById.get(String(p))).find(Boolean);
          if (matchedUser) return makeSelectChain([matchedUser]);
          const byTok = usersList.find((u) => params.includes(u.collectorToken));
          if (byTok) return makeSelectChain([byTok]);
          return makeSelectChain([]);
        }
        if (rows === machinesList) {
          const filtered = machinesList.filter((m) => {
            const matchesIdOrName =
              params.includes(m.collectorTokenHash) || params.includes(m.name) || params.includes(m.id);
            const hasUserParam = usersList.some((u) => params.includes(u.id));
            if (hasUserParam) {
              const userMatches = params.includes(m.userId);
              if (!userMatches) return false;
              // userMachineIds query only filters by userId
              if (!matchesIdOrName && !params.some((p) => typeof p === "string" && p.startsWith("dev-"))) {
                return true;
              }
            }
            return matchesIdOrName;
          });
          return makeSelectChain(filtered);
        }
        return makeSelectChain(rows);
      },
      orderBy: () => chain,
      limit: () => promise,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return chain;
  };

  const db = {
    select: () => makeSelectChain([]),
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        auditInserts.push(row);
        return Promise.resolve([row]);
      },
    }),
    update: () => ({
      set: () => ({
        where: () => Promise.resolve([]),
      }),
    }),
  } as unknown as Db;

  return { db, auditInserts };
}

function extractDrizzleParams(node: unknown, out: unknown[] = [], depth = 0): unknown[] {
  if (depth > 14 || node === null || node === undefined) return out;
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractDrizzleParams(item, out, depth + 1);
    return out;
  }
  if (typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if ("value" in rec && (typeof rec.value === "string" || typeof rec.value === "number" || Array.isArray(rec.value))) {
      extractDrizzleParams(rec.value, out, depth + 1);
    }
    if ("queryChunks" in rec && Array.isArray(rec.queryChunks)) {
      for (const ch of rec.queryChunks) extractDrizzleParams(ch, out, depth + 1);
    }
  }
  return out;
}

class MockWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
    cb?.();
  }

  close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.emit("close", code ?? 1000);
  }

  emitIncoming(msg: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(msg));
  }
}

class MockRedisForRd {
  kv = new Map<string, string>();
  lists = new Map<string, string[]>();
  published: { channel: string; message: string }[] = [];

  async get(k: string): Promise<string | null> {
    return this.kv.get(k) ?? null;
  }
  async set(k: string, v: string): Promise<"OK"> {
    this.kv.set(k, v);
    return "OK";
  }
  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) {
      if (this.kv.delete(k)) n++;
      if (this.lists.delete(k)) n++;
    }
    return n;
  }
  async publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    return 1;
  }
  multi() {
    const ops: (() => unknown)[] = [];
    const m = {
      rpush: (k: string, v: string) => {
        ops.push(() => {
          const list = this.lists.get(k) ?? [];
          list.push(v);
          this.lists.set(k, list);
          return list.length;
        });
        return m;
      },
      ltrim: (k: string, start: number, stop: number) => {
        ops.push(() => {
          const list = this.lists.get(k) ?? [];
          const len = list.length;
          const s = start < 0 ? Math.max(0, len + start) : start;
          const e = stop < 0 ? len + stop : stop;
          this.lists.set(k, list.slice(s, e + 1));
          return "OK";
        });
        return m;
      },
      lrange: (k: string, start: number, stop: number) => {
        ops.push(() => {
          const list = this.lists.get(k) ?? [];
          const len = list.length;
          const s = start < 0 ? Math.max(0, len + start) : start;
          const e = stop < 0 ? len + stop : stop;
          return list.slice(s, e + 1);
        });
        return m;
      },
      expire: () => {
        ops.push(() => 1);
        return m;
      },
      del: (k: string) => {
        ops.push(() => (this.lists.delete(k) ? 1 : 0));
        return m;
      },
      exec: async () => ops.map((fn) => [null, fn()] as [null, unknown]),
    };
    return m;
  }
}

async function readSseChunksUntil(
  res: Response,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let acc = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (result.value) {
        acc += dec.decode(result.value, { stream: true });
        if (predicate(acc)) return acc;
      }
      if (result.done) return acc;
    }
    return acc;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

afterEach(async () => {
  remoteDesktopService.resetForTests();
  rateLimit.resetLocalForTests();
  clearAuthUserCacheForTests();
  clearDeviceReportsForTests();
  invalidateUserMachineIdsCache();
  vi.restoreAllMocks();
});

// ============================================================================
// 1. TURN HMAC-SHA1 Ephemeral Credential Generation & Config Bounds
// ============================================================================
describe("1. TURN HMAC-SHA1 ephemeral credentials & ICE configuration", () => {
  it("generates coturn REST API HMAC-SHA1 ephemeral credentials with expiry timestamp and never leaks turnSecret", () => {
    const settings = makeSettings({
      MEMENTO_STUN_URLS: "stun:stun1.example.com:3478, stun:stun2.example.com:3478",
      MEMENTO_TURN_URLS: "turn:turn.example.com:3478?transport=udp, turns:turn.example.com:5349?transport=tcp",
      MEMENTO_TURN_SECRET: "coturn-shared-secret-xyz",
      MEMENTO_TURN_TTL_SEC: "1800",
    });

    const nowSec = 1_767_000_000;
    const { iceServers, hasTurn } = buildRemoteDesktopIceServers(settings, "11111111-1111-4111-8111-111111111111", nowSec);

    expect(hasTurn).toBe(true);
    expect(iceServers).toHaveLength(4);
    expect(iceServers[0]).toEqual({ urls: "stun:stun1.example.com:3478" });
    expect(iceServers[1]).toEqual({ urls: "stun:stun2.example.com:3478" });

    const expectedUser = `${nowSec + 1800}:${"11111111-1111-4111-8111-111111111111".slice(0, 24)}`;
    const expectedCred = createHmac("sha1", "coturn-shared-secret-xyz").update(expectedUser, "utf8").digest("base64");

    expect(iceServers[2]).toEqual({
      urls: "turn:turn.example.com:3478?transport=udp",
      username: expectedUser,
      credential: expectedCred,
    });
    expect(iceServers[3]).toEqual({
      urls: "turns:turn.example.com:5349?transport=tcp",
      username: expectedUser,
      credential: expectedCred,
    });
    expect(JSON.stringify(iceServers)).not.toContain("coturn-shared-secret-xyz");
  });

  it("clamps turnTtlSec into [300, 86400], falls back to static TURN credentials, and sets hasTurn=false without TURN", () => {
    const lowTtl = loadSettings({ MEMENTO_TURN_TTL_SEC: "10" });
    const highTtl = loadSettings({ MEMENTO_TURN_TTL_SEC: "999999" });
    expect(lowTtl.turnTtlSec).toBe(300);
    expect(highTtl.turnTtlSec).toBe(86_400);

    const staticTurn = makeSettings({
      MEMENTO_TURN_SECRET: "",
      MEMENTO_TURN_URLS: "turn:static.example.com:3478",
      MEMENTO_TURN_USERNAME: "static-user",
      MEMENTO_TURN_CREDENTIAL: "static-pass",
    });
    const staticRes = buildRemoteDesktopIceServers(staticTurn, ALICE_ID, 1_767_000_000);
    expect(staticRes.hasTurn).toBe(true);
    expect(staticRes.iceServers.at(-1)).toEqual({
      urls: "turn:static.example.com:3478",
      username: "static-user",
      credential: "static-pass",
    });

    const stunOnly = makeSettings({
      MEMENTO_TURN_URLS: "",
      MEMENTO_TURN_SECRET: "",
      MEMENTO_TURN_USERNAME: "",
      MEMENTO_TURN_CREDENTIAL: "",
    });
    const stunOnlyRes = buildRemoteDesktopIceServers(stunOnly, ALICE_ID, 1_767_000_000);
    expect(stunOnlyRes.hasTurn).toBe(false);
    expect(stunOnlyRes.iceServers.length).toBeGreaterThan(0);
    expect(stunOnlyRes.iceServers.every((s) => s.username === undefined && s.credential === undefined)).toBe(true);
  });

  it("fetches and caches dynamic ephemeral TURN credentials from Cloudflare Realtime TURN API", async () => {
    resetCloudflareTurnCacheForTests();
    const cfSettings = makeSettings({
      MEMENTO_STUN_URLS: "stun:stun.miwifi.com:3478,stun:stun.cloudflare.com:3478",
      MEMENTO_TURN_URLS: "",
      MEMENTO_TURN_SECRET: "",
      MEMENTO_CF_TURN_KEY_ID: "cf-key-abc123",
      MEMENTO_CF_TURN_API_TOKEN: "cf-secret-api-token-never-leak",
      MEMENTO_TURN_TTL_SEC: "3600",
    });

    const calls: { url: string; init?: RequestInit }[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          iceServers: [
            { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
            {
              urls: [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:3478?transport=tcp",
                "turns:turn.cloudflare.com:5349?transport=tcp",
              ],
              username: "cf-ephemeral-user",
              credential: "cf-ephemeral-pass",
            },
          ],
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const nowMs = 1_767_000_000_000;
    const [res1, res2] = await Promise.all([
      resolveRemoteDesktopIceServers(cfSettings, ALICE_ID, { fetchFn: mockFetch, nowMs }),
      resolveRemoteDesktopIceServers(cfSettings, ALICE_ID, { fetchFn: mockFetch, nowMs }),
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/cf-key-abc123/credentials/generate-ice-servers");
    expect((calls[0]!.init?.headers as Record<string, string>)?.Authorization).toBe("Bearer cf-secret-api-token-never-leak");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ ttl: 3600, customIdentifier: ALICE_ID });

    expect(res1.hasTurn).toBe(true);
    expect(res2.hasTurn).toBe(true);
    expect(JSON.stringify(res1.iceServers)).not.toContain("cf-secret-api-token-never-leak");
    // Deduplicated stun:stun.cloudflare.com:3478, kept stun:53 + TURN entry
    expect(res1.iceServers).toEqual([
      { urls: "stun:stun.miwifi.com:3478" },
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.cloudflare.com:53" },
      {
        urls: [
          "turn:turn.cloudflare.com:3478?transport=udp",
          "turn:turn.cloudflare.com:3478?transport=tcp",
          "turns:turn.cloudflare.com:5349?transport=tcp",
        ],
        username: "cf-ephemeral-user",
        credential: "cf-ephemeral-pass",
      },
    ]);

    // Subsequent call within TTL reuses cache without hitting Cloudflare again
    const res3 = await resolveRemoteDesktopIceServers(cfSettings, ALICE_ID, {
      fetchFn: mockFetch,
      nowMs: nowMs + 60_000,
    });
    expect(calls).toHaveLength(1);
    expect(res3.hasTurn).toBe(true);

    // After half-TTL expiry (>1800s), refreshes credentials
    await resolveRemoteDesktopIceServers(cfSettings, ALICE_ID, {
      fetchFn: mockFetch,
      nowMs: nowMs + 1_801_000,
    });
    expect(calls).toHaveLength(2);
  });

  it("supports single-object Cloudflare iceServers payload and gracefully falls back to STUN on Cloudflare errors", async () => {
    resetCloudflareTurnCacheForTests();
    const cfSettings = makeSettings({
      MEMENTO_TURN_URLS: "",
      MEMENTO_TURN_SECRET: "",
      MEMENTO_CF_TURN_KEY_ID: "cf-key-single",
      MEMENTO_CF_TURN_API_TOKEN: "cf-token-single",
    });

    const singleObjFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          iceServers: {
            urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
            username: "u-single",
            credential: "p-single",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const okRes = await resolveRemoteDesktopIceServers(cfSettings, ALICE_ID, { fetchFn: singleObjFetch });
    expect(okRes.hasTurn).toBe(true);
    expect(okRes.iceServers.some((s) => s.username === "u-single" && s.credential === "p-single")).toBe(true);

    resetCloudflareTurnCacheForTests();
    const errFetch = vi.fn(async () => new Response("upstream error", { status: 503 })) as unknown as typeof fetch;
    const fallbackRes = await resolveRemoteDesktopIceServers(cfSettings, BOB_ID, { fetchFn: errFetch });
    expect(fallbackRes.hasTurn).toBe(false);
    expect(fallbackRes.iceServers.length).toBeGreaterThan(0);

    const netErrFetch = vi.fn(async () => {
      throw new Error("network timeout");
    }) as unknown as typeof fetch;
    const netFallback = await resolveRemoteDesktopIceServers(cfSettings, BOB_ID, { fetchFn: netErrFetch });
    expect(netFallback.hasTurn).toBe(false);
  });
});

// ============================================================================
// 2. Strict Cross-User Isolation, Offline 503, and View-Only Enforcement
// ============================================================================
describe("2. Cross-user isolation, offline handling, view_only guard & full signaling lifecycle", () => {
  it("isolates sessions strictly across users (User B gets 403 on offer/ice/control/events/delete of User A's session)", async () => {
    const settings = makeSettings();
    const alice = makeUser({ id: ALICE_ID, email: "alice@example.com", name: "Alice", role: "viewer" });
    const bob = makeUser({ id: BOB_ID, email: "bob@example.com", name: "Bob", role: "viewer" });
    const aliceMac = makeMachine({ id: MACHINE_A_ID, collectorTokenHash: "dev-alice-mac", userId: ALICE_ID });

    const { db } = makeStatefulMockDb([alice, bob], [aliceMac]);
    const app = createApp({ settings, db, redis: () => null });

    const aliceTok = await createAccessToken(alice.id, alice.role, settings.secretKey, 60);
    const bobTok = await createAccessToken(bob.id, bob.role, settings.secretKey, 60);
    const aliceHeaders = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };
    const bobHeaders = { authorization: `Bearer ${bobTok}`, "content-type": "application/json" };

    vi.spyOn(wsManager, "isOnline").mockImplementation((id) => id === "dev-alice-mac");
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({
      ok: true,
      supported: true,
      platform: "darwin",
      displays: [{ id: "disp-1", label: "Built-in", width: 2560, height: 1600, x: 0, y: 0, scaleFactor: 2, primary: true }],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
    });

    // User A creates session
    const createRes = await app.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ device_id: "dev-alice-mac" }),
    });
    expect(createRes.status).toBe(200);
    const { session_id: sid } = (await createRes.json()) as { session_id: string };
    expect(sid).toBeTruthy();

    // User B cannot query Alice's device status (404/403)
    const bobStatus = await app.request("/api/remote-desktop/devices/dev-alice-mac/status", {
      headers: { authorization: `Bearer ${bobTok}` },
    });
    expect([403, 404]).toContain(bobStatus.status);

    // User B cannot send offer / ice / control / events / delete on User A's session
    const bobOffer = await app.request(`/api/remote-desktop/sessions/${sid}/offer`, {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({ sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" }),
    });
    expect(bobOffer.status).toBe(403);

    const bobIce = await app.request(`/api/remote-desktop/sessions/${sid}/ice`, {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({ candidate: { candidate: "candidate:1 1 UDP 1 1.2.3.4 5000 typ host" } }),
    });
    expect(bobIce.status).toBe(403);

    const bobControl = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers: bobHeaders,
      body: JSON.stringify({ command: { type: "mouse_move", x: 0.5, y: 0.5 } }),
    });
    expect(bobControl.status).toBe(403);

    const bobEvents = await app.request(`/api/remote-desktop/sessions/${sid}/events`, {
      headers: { authorization: `Bearer ${bobTok}` },
    });
    expect(bobEvents.status).toBe(403);

    const bobDelete = await app.request(`/api/remote-desktop/sessions/${sid}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bobTok}` },
    });
    expect(bobDelete.status).toBe(403);

    // Session is still alive for Alice
    expect(await remoteDesktopService.getSession(sid)).not.toBeNull();
  });

  it("returns 503 when device is offline, and gracefully falls back when rd_probe times out", async () => {
    const settings = makeSettings();
    const alice = makeUser();
    const aliceMac = makeMachine();
    const { db } = makeStatefulMockDb([alice], [aliceMac]);
    const app = createApp({ settings, db, redis: () => null });
    const aliceTok = await createAccessToken(alice.id, alice.role, settings.secretKey, 60);
    const headers = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };

    vi.spyOn(wsManager, "isOnline").mockReturnValue(false);
    vi.spyOn(wsManager, "isOnlineAsync").mockResolvedValue(false);

    // Offline status returns 200 with online: false, supported: false, and TURN config
    const offStatus = await app.request("/api/remote-desktop/devices/dev-alice-mac/status", { headers });
    expect(offStatus.status).toBe(200);
    const offJson = (await offStatus.json()) as Record<string, unknown>;
    expect(offJson).toMatchObject({
      device_id: "dev-alice-mac",
      online: false,
      supported: false,
      has_turn: true,
    });

    // Starting session on offline device returns 503
    const offCreate = await app.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-mac" }),
    });
    expect(offCreate.status).toBe(503);

    // Online legacy daemon that does not respond to rd_probe -> friendly fallback message
    vi.spyOn(wsManager, "isOnline").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ error: "设备 8 秒没有回应", code: "timeout" });

    const legacyStatus = await app.request("/api/remote-desktop/devices/dev-alice-mac/status", { headers });
    expect(legacyStatus.status).toBe(200);
    const legacyJson = (await legacyStatus.json()) as { online: boolean; supported: boolean; reason?: string };
    expect(legacyJson.online).toBe(true);
    expect(legacyJson.supported).toBe(false);
    expect(legacyJson.reason).toContain("新版桌面端");
  });

  it("enforces view_only mode server-side: blocks input commands with 403 while permitting display/quality/audio/wake/ping", async () => {
    const settings = makeSettings();
    const alice = makeUser();
    const aliceMac = makeMachine();
    const { db } = makeStatefulMockDb([alice], [aliceMac]);
    const app = createApp({ settings, db, redis: () => null });
    const aliceTok = await createAccessToken(alice.id, alice.role, settings.secretKey, 60);
    const headers = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };

    vi.spyOn(wsManager, "isOnline").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ ok: true, supported: true, displays: [] });
    const sendSpy = vi.spyOn(wsManager, "sendToDevice").mockResolvedValue(true);

    const createRes = await app.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-mac", view_only: true }),
    });
    expect(createRes.status).toBe(200);
    const { session_id: sid } = (await createRes.json()) as { session_id: string };

    const blockedCommands = [
      { type: "mouse_move", x: 0.3, y: 0.4 },
      { type: "mouse_down", x: 0.3, y: 0.4, button: "left" },
      { type: "mouse_up", x: 0.3, y: 0.4, button: "left" },
      { type: "mouse_dblclick", x: 0.3, y: 0.4, button: "left" },
      { type: "mouse_wheel", x: 0.3, y: 0.4, deltaX: 0, deltaY: 120 },
      { type: "key_down", code: "KeyA", key: "a" },
      { type: "key_up", code: "KeyA", key: "a" },
      { type: "shortcut", keys: ["Meta", "KeyC"] },
      { type: "text", text: "hello" },
      { type: "clipboard_set", text: "copied" },
      { type: "clipboard_get" },
    ];
    for (const cmd of blockedCommands) {
      const res = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: cmd }),
      });
      expect(res.status).toBe(403);
    }
    expect(sendSpy).not.toHaveBeenCalled();

    const allowedCommands = [
      { type: "switch_display", displayId: "disp-2" },
      { type: "set_quality", quality: "hd", maxFps: 30 },
      { type: "set_audio", enabled: true },
      { type: "wake_display" },
      { type: "ping", ts: 12345 },
    ];
    for (const cmd of allowedCommands) {
      const res = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: cmd }),
      });
      expect(res.status).toBe(200);
    }
    expect(sendSpy).toHaveBeenCalledTimes(allowedCommands.length);

    // Invalid command payload returns 400
    const badCmd = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: { type: "exec_shell", cmd: "rm -rf /" } }),
    });
    expect(badCmd.status).toBe(400);
  });

  it("runs complete status -> create -> offer/answer -> bidirectional trickle ICE + buffering -> control -> close lifecycle with audit logs", async () => {
    const settings = makeSettings();
    const alice = makeUser();
    const aliceMac = makeMachine();
    const { db, auditInserts } = makeStatefulMockDb([alice], [aliceMac]);
    const app = createApp({ settings, db, redis: () => null });
    const aliceTok = await createAccessToken(alice.id, alice.role, settings.secretKey, 60);
    const streamTicket = await createScopedTicket(alice.id, alice.role, settings.secretKey, 600, "stream_ticket");
    const headers = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };

    const displays = [
      { id: "disp-1", label: "主显示器", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
    ];
    vi.spyOn(wsManager, "isOnline").mockImplementation((id) => id === "dev-alice-mac");
    const reqSpy = vi.spyOn(wsManager, "requestDevice").mockImplementation(async (_dev, payload) => {
      if (payload.type === "rd_probe") {
        return {
          ok: true,
          supported: true,
          platform: "darwin",
          displays,
          permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
        };
      }
      if (payload.type === "rd_offer") {
        // Simulate host emitting early ICE candidates BEFORE viewer opens SSE!
        const sid = String(payload.session_id);
        remoteDesktopService.publishHostEvent(sid, {
          type: "rd_ice",
          session_id: sid,
          candidate: { candidate: "candidate:early1 1 UDP 2122260223 192.168.1.10 55000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
        });
        remoteDesktopService.publishHostEvent(sid, {
          type: "rd_ice",
          session_id: sid,
          candidate: { candidate: "candidate:early2 1 UDP 1686052607 203.0.113.5 55001 typ srflx", sdpMid: "0", sdpMLineIndex: 0 },
        });
        return {
          ok: true,
          answer_sdp: "v=0\r\no=host 2 2 IN IP4 127.0.0.1\r\ns=answer\r\n",
          displays,
          active_display_id: "disp-1",
          platform: "darwin",
          permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
        };
      }
      return { ok: false, error: "unexpected" };
    });
    const sentFrames: Record<string, unknown>[] = [];
    vi.spyOn(wsManager, "sendToDevice").mockImplementation(async (_dev, payload) => {
      sentFrames.push(payload);
      return true;
    });

    // 1) Status check
    const statusRes = await app.request("/api/remote-desktop/devices/dev-alice-mac/status", { headers });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      device_id: "dev-alice-mac",
      online: true,
      supported: true,
      platform: "darwin",
      has_turn: true,
    });

    // 2) Create session
    const createRes = await app.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-mac", quality: "hd", audio: true }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { session_id: string; has_turn: boolean; ice_servers: unknown[] };
    expect(created.has_turn).toBe(true);
    const sid = created.session_id;

    // 3) Offer -> Answer (also emits 2 buffered early host ICE candidates)
    const offerRes = await app.request(`/api/remote-desktop/sessions/${sid}/offer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\no=viewer 1 1 IN IP4 127.0.0.1\r\n", quality: "ultra", fps: 60, audio: true }),
    });
    expect(offerRes.status).toBe(200);
    const offerJson = (await offerRes.json()) as { ok: boolean; answer_sdp: string; active_display_id: string };
    expect(offerJson).toMatchObject({
      ok: true,
      answer_sdp: "v=0\r\no=host 2 2 IN IP4 127.0.0.1\r\ns=answer\r\n",
      active_display_id: "disp-1",
    });
    expect(reqSpy).toHaveBeenCalledWith(
      "dev-alice-mac",
      expect.objectContaining({ type: "rd_offer", session_id: sid, viewer_name: "Alice", quality: "ultra", fps: 60 }),
      20,
    );

    // The login JWT is only accepted in the Authorization header, never in the URL
    for (const param of ["token", "access_token"]) {
      const jwtInUrl = await app.request(
        `/api/remote-desktop/sessions/${sid}/events?${param}=${encodeURIComponent(aliceTok)}`,
      );
      expect(jwtInUrl.status).toBe(401);
    }

    // 4) Open SSE via query ?token=<stream_ticket> (EventSource mode): receives buffered early candidates + live events + closes on rd_ended
    const sseRes = await app.request(
      `/api/remote-desktop/sessions/${sid}/events?token=${encodeURIComponent(streamTicket)}`,
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("cache-control")).toBe("no-cache");
    expect(sseRes.headers.get("x-accel-buffering")).toBe("no");

    // 5) Viewer sends trickle ICE & mouse control to host while SSE is open
    const iceRes = await app.request(`/api/remote-desktop/sessions/${sid}/ice`, {
      method: "POST",
      headers,
      body: JSON.stringify({ candidate: { candidate: "candidate:viewer1 1 UDP 1 198.51.100.2 40000 typ srflx" } }),
    });
    expect(iceRes.status).toBe(200);

    const ctrlRes = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: { type: "mouse_move", x: 1.5, y: -0.2 } }),
    });
    expect(ctrlRes.status).toBe(200);
    expect(sentFrames).toContainEqual({
      type: "rd_ice",
      session_id: sid,
      candidate: { candidate: "candidate:viewer1 1 UDP 1 198.51.100.2 40000 typ srflx" },
    });
    // Coordinates clamped by parseRemoteDesktopInputMessage
    expect(sentFrames).toContainEqual({
      type: "rd_control",
      session_id: sid,
      command: { type: "mouse_move", x: 1, y: 0 },
    });

    // Emit live state event then close session via DELETE
    setTimeout(() => {
      remoteDesktopService.publishHostEvent(sid, { type: "rd_state", session_id: sid, state: "connected" });
      void app.request(`/api/remote-desktop/sessions/${sid}`, { method: "DELETE", headers });
    }, 25);

    const sseBody = await readSseChunksUntil(sseRes, (txt) => txt.includes('"type":"ended"'), 2500);
    expect(sseBody).toContain('"type":"ice"');
    expect(sseBody).toContain("candidate:early1");
    expect(sseBody).toContain("candidate:early2");
    expect(sseBody).toContain('"type":"state"');
    expect(sseBody).toContain('"type":"ended"');
    expect(sseBody).toContain("event: message\n");

    // Verify rd_close sent to device and session deleted
    expect(sentFrames).toContainEqual({ type: "rd_close", session_id: sid, reason: "viewer_closed" });
    expect(await remoteDesktopService.getSession(sid)).toBeNull();

    // Verify start & stop audit logs recorded
    const actions = auditInserts.map((a) => a.action);
    expect(actions).toContain("remote_desktop.start");
    expect(actions).toContain("remote_desktop.stop");
  });

  it("refuses remote desktop session creation when MEMENTO_REMOTE_EXEC is off and rate-limits excessive starts", async () => {
    const disabledSettings = makeSettings({ MEMENTO_REMOTE_EXEC: "0" });
    const alice = makeUser();
    const aliceMac = makeMachine();
    const { db } = makeStatefulMockDb([alice], [aliceMac]);
    const disabledApp = createApp({ settings: disabledSettings, db, redis: () => null });
    const tok = await createAccessToken(alice.id, alice.role, disabledSettings.secretKey, 60);
    const headers = { authorization: `Bearer ${tok}`, "content-type": "application/json" };

    const denied = await disabledApp.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-mac" }),
    });
    expect(denied.status).toBe(403);

    // Rate limit check (20/min -> 21st returns 429)
    const enabledSettings = makeSettings({ MEMENTO_REMOTE_EXEC: "1" });
    const enabledApp = createApp({ settings: enabledSettings, db, redis: () => null });
    vi.spyOn(wsManager, "isOnline").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ ok: true, supported: true, displays: [] });

    for (let i = 0; i < 20; i++) {
      const r = await enabledApp.request("/api/remote-desktop/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: "dev-alice-mac" }),
      });
      expect(r.status).toBe(200);
    }
    const limited = await enabledApp.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-mac" }),
    });
    expect(limited.status).toBe(429);
  });
});

// ============================================================================
// 3. Multi-Replica Redis Sync, ICE Buffer Limits & Device WS Anti-Spoofing
// ============================================================================
describe("3. Multi-replica Redis session/ICE relay & device WebSocket rd_* anti-spoofing", () => {
  it("caps buffered unconsumed ICE candidates at 64 and evicts entries older than 30s", async () => {
    const svc = new RemoteDesktopService(new Cluster("pod-buf-test"));
    try {
      const session = await svc.createSession({
        ownerUserId: ALICE_ID,
        deviceId: "dev-alice-mac",
        deviceName: "Alice-Mac",
        machineId: MACHINE_A_ID,
      });

      // Push 80 candidates before SSE attaches -> keeps latest 64
      for (let i = 0; i < 80; i++) {
        svc.publishHostEvent(session.id, {
          type: "rd_ice",
          session_id: session.id,
          candidate: { candidate: `cand-${i}` },
        });
      }

      const { buffered, unsubscribe } = await svc.subscribeEvents(session.id, () => {});
      unsubscribe();
      expect(buffered).toHaveLength(RD_ICE_BUFFER_MAX);
      expect((buffered[0]!.candidate as { candidate: string }).candidate).toBe("cand-16");
      expect((buffered[63]!.candidate as { candidate: string }).candidate).toBe("cand-79");

      // Entries older than 30s are swept
      svc.publishHostEvent(session.id, {
        type: "rd_ice",
        session_id: session.id,
        candidate: { candidate: "stale-cand" },
      });
      svc.sweepExpired(Date.now() + RD_ICE_BUFFER_TTL_MS + 1000);
      const afterSweep = await svc.subscribeEvents(session.id, () => {});
      afterSweep.unsubscribe();
      expect(afterSweep.buffered).toHaveLength(0);
    } finally {
      svc.dispose();
    }
  });

  it("shares sessions and early ICE candidates across replicas via Redis JSON & Pub/Sub", async () => {
    const mockR = new MockRedisForRd();
    const clA = new Cluster("pod-a");
    const clB = new Cluster("pod-b");
    (clA as unknown as { cmd: Redis; available: boolean }).cmd = mockR as unknown as Redis;
    (clA as unknown as { available: boolean }).available = true;
    (clB as unknown as { cmd: Redis; available: boolean }).cmd = mockR as unknown as Redis;
    (clB as unknown as { available: boolean }).available = true;

    const svcA = new RemoteDesktopService(clA);
    const svcB = new RemoteDesktopService(clB);
    try {
      const created = await svcA.createSession({
        ownerUserId: ALICE_ID,
        deviceId: "dev-alice-mac",
        deviceName: "Alice-Mac",
        machineId: MACHINE_A_ID,
        viewOnly: false,
      });
      expect(mockR.kv.has(`${RD_SESSION_KEY_PREFIX}${created.id}`)).toBe(true);

      // Replica B hydrates session directly from Redis
      const loadedOnB = await svcB.getSession(created.id);
      expect(loadedOnB).toMatchObject({
        id: created.id,
        ownerUserId: ALICE_ID,
        deviceId: "dev-alice-mac",
        machineId: MACHINE_A_ID,
      });

      // Host WS on Replica A publishes early ICE before viewer connects on Replica B
      svcA.publishHostEvent(created.id, {
        type: "rd_ice",
        session_id: created.id,
        candidate: { candidate: "cross-pod-early-cand" },
      });
      await clA.flush();

      // Viewer connects SSE on Replica B -> replays early candidate from Redis buffer
      const subB = await svcB.subscribeEvents(created.id, () => {});
      subB.unsubscribe();
      expect(subB.buffered).toHaveLength(1);
      expect((subB.buffered[0]!.candidate as { candidate: string }).candidate).toBe("cross-pod-early-cand");
    } finally {
      svcA.dispose();
      svcB.dispose();
    }
  });

  it("handles rd_reply via wsManager.resolveReq and blocks foreign devices from spoofing rd_ice/rd_ended over device WS", async () => {
    const settings = makeSettings();
    const alice = makeUser({ id: ALICE_ID, collectorToken: "col-alice" });
    const bob = makeUser({ id: BOB_ID, collectorToken: "col-bob" });
    const macA = makeMachine({
      id: MACHINE_A_ID,
      name: "Shared-Name (Darwin)",
      collectorTokenHash: "dev-alice-ws",
      userId: ALICE_ID,
      remoteExecKey: "exec-key-alice",
    });
    const macB = makeMachine({
      id: MACHINE_B_ID,
      name: "Shared-Name (Darwin)",
      collectorTokenHash: "dev-bob-ws",
      userId: BOB_ID,
      remoteExecKey: "exec-key-bob",
    });
    const { db } = makeStatefulMockDb([alice, bob], [macA, macB]);
    const deps: Deps = { settings, db, redis: () => null };

    const wsA = new MockWs();
    const wsB = new MockWs();
    await handleDeviceWsConnection(
      wsA as unknown as WebSocket,
      "dev-alice-ws",
      "/api/tasks/ws/dev-alice-ws?token=col-alice&key=exec-key-alice",
      {},
      deps,
    );
    await handleDeviceWsConnection(
      wsB as unknown as WebSocket,
      "dev-bob-ws",
      "/api/tasks/ws/dev-bob-ws?token=col-bob&key=exec-key-bob",
      {},
      deps,
    );

    try {
      // 1) rd_probe -> rd_reply resolved through wsManager.resolveReq end-to-end
      const probePromise = wsManager.requestDevice("dev-alice-ws", { type: "rd_probe" }, 5);
      await new Promise((r) => setTimeout(r, 20));
      const sentProbe = wsA.sent.find((m) => m.type === "rd_probe");
      expect(sentProbe?.req_id).toBeTruthy();

      wsA.emitIncoming({
        type: "rd_reply",
        req_id: sentProbe!.req_id,
        ok: true,
        supported: true,
        platform: "darwin",
        displays: [],
      });
      const probeResp = await probePromise;
      expect(probeResp).toMatchObject({ ok: true, supported: true, platform: "darwin" });

      // 2) Create session bound to Machine A; verify Machine B (even with identical hostname) cannot spoof events
      const session = await remoteDesktopService.createSession({
        id: randomUUID(),
        ownerUserId: ALICE_ID,
        deviceId: "dev-alice-ws",
        deviceName: macA.name,
        machineId: macA.id,
      });

      const received: Record<string, unknown>[] = [];
      const sub = await remoteDesktopService.subscribeEvents(session.id, (ev) => {
        received.push(ev);
      });

      // Machine B attempts to spoof rd_ice and rd_ended into Machine A's session
      wsB.emitIncoming({
        type: "rd_ice",
        session_id: session.id,
        candidate: { candidate: "spoofed-candidate" },
      });
      wsB.emitIncoming({
        type: "rd_ended",
        session_id: session.id,
        reason: "spoofed_kill",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(received).toHaveLength(0);
      expect(await remoteDesktopService.getSession(session.id)).not.toBeNull();

      // Legitimate Machine A sends rd_ice & rd_ended -> delivered and cleans up session
      wsA.emitIncoming({
        type: "rd_ice",
        session_id: session.id,
        candidate: { candidate: "legit-host-cand" },
      });
      wsA.emitIncoming({
        type: "rd_ended",
        session_id: session.id,
        reason: "host_stopped",
      });
      await new Promise((r) => setTimeout(r, 30));
      sub.unsubscribe();

      expect(received.map((e) => e.type)).toEqual(["rd_ice", "rd_ended"]);
      expect(await remoteDesktopService.getSession(session.id)).toBeNull();
    } finally {
      wsA.close();
      wsB.close();
      await wsManager.unregister("dev-alice-ws", wsA);
      await wsManager.unregister("dev-bob-ws", wsB);
    }
  });

  it("forwards ice_restart on offer renegotiation and enforces view_only on lock_screen/file_start while allowing request_keyframe", async () => {
    const settings = makeSettings();
    const alice = makeUser({ id: ALICE_ID, email: "alice@example.com", name: "Alice", role: "viewer" });
    const aliceMac = makeMachine({ id: MACHINE_A_ID, collectorTokenHash: "dev-alice-v2", userId: ALICE_ID });
    const { db } = makeStatefulMockDb([alice], [aliceMac]);
    const app = createApp({ settings, db, redis: () => null });
    const aliceTok = await createAccessToken(alice.id, alice.role, settings.secretKey, 60);
    const headers = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };

    vi.spyOn(wsManager, "isOnline").mockImplementation((id) => id === "dev-alice-v2");
    const sentPayloads: Record<string, unknown>[] = [];
    vi.spyOn(wsManager, "requestDevice").mockImplementation(async (_id, payload) => {
      sentPayloads.push(payload);
      if (payload.type === "rd_probe") {
        return { ok: true, supported: true, platform: "darwin", displays: [] };
      }
      return { ok: true, answer_sdp: "v=0\r\nanswer-ice-restart\r\n", displays: [] };
    });
    vi.spyOn(wsManager, "sendToDevice").mockResolvedValue(true);

    const createRes = await app.request("/api/remote-desktop/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: "dev-alice-v2", view_only: true }),
    });
    expect(createRes.status).toBe(200);
    const { session_id: sid } = (await createRes.json()) as { session_id: string };

    const restartRes = await app.request(`/api/remote-desktop/sessions/${sid}/offer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\nrestart-offer\r\n", ice_restart: true }),
    });
    expect(restartRes.status).toBe(200);
    const offerSent = sentPayloads.find((p) => p.type === "rd_offer");
    expect(offerSent?.ice_restart).toBe(true);

    const keyframeRes = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "request_keyframe" }),
    });
    expect(keyframeRes.status).toBe(200);

    const lockRes = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "lock_screen" }),
    });
    expect(lockRes.status).toBe(403);

    const fileRes = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "file_start", transferId: "tx1", name: "a.txt", size: 10 }),
    });
    expect(fileRes.status).toBe(403);

    for (const blockedCmd of [
      { type: "set_privacy_screen", enabled: true },
      { type: "clipboard_set_image", mime: "image/png", data: "iVBORw0KGgo=" },
      { type: "fs_list", reqId: "req_1" },
      { type: "fs_download_start", transferId: "dl_1", path: "/tmp/a.txt" },
    ]) {
      const blockedRes = await app.request(`/api/remote-desktop/sessions/${sid}/control`, {
        method: "POST",
        headers,
        body: JSON.stringify(blockedCmd),
      });
      expect(blockedRes.status).toBe(403);
    }
  });
});
