import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import type { UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import type { Settings } from "../src/config";
import type { AppEnv, Deps } from "../src/context";
import { deviceTasks, machines, users } from "../src/db/pulled/schema";
import { errorResponse } from "../src/http";
import { taskRoutes } from "../src/routes/tasks";
import { popFollowups } from "../src/services/ask-followups";
import { loadChatAttachment, storeUploadedAttachment } from "../src/services/chat-attachments";
import { loadChatImage } from "../src/services/chat-images";
import type { Cluster } from "../src/services/cluster";
import { clearDeviceReportsForTests, recordOwner, setDeviceCapabilities } from "../src/services/device-reports";
import { DeviceConnectionManager, wsManager, type WsLike } from "../src/services/ws-manager";

const SECRET = "task-media-steer-test-secret-32-chars-minimum";
const PNG_1X1_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

interface FakeTaskRow {
  id: string;
  deviceId: string;
  machineId: string | null;
  userId: string;
  action: string;
  status: string;
  payload: Record<string, unknown>;
}

interface FakeMachineRow {
  id: string;
  name: string;
  collectorTokenHash: string;
  collectorVersion: string | null;
}

function makeFakeWs(): { ws: WsLike; sent: Record<string, unknown>[] } {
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

function makeTaskTestApp(opts: {
  storageDir: string;
  usersById: Record<string, UserRow>;
  tasksById: Map<string, FakeTaskRow>;
  machinesList: FakeMachineRow[];
}) {
  const settings = {
    storageDir: opts.storageDir,
    secretKey: SECRET,
    algorithm: "HS256",
    s3Endpoint: "",
    s3Bucket: "memento",
    s3AccessKey: "",
    s3SecretKey: "",
    singleUserMode: false,
    remoteExec: true,
    maxAttachmentMb: 500,
  } as unknown as Settings;

  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization") || "";
    let picked = Object.values(opts.usersById)[0]!;
    if (auth.startsWith("Bearer ")) {
      try {
        const payload = JSON.parse(Buffer.from(auth.slice(7).split(".")[1]!, "base64url").toString("utf8")) as { sub?: string };
        if (payload.sub && opts.usersById[payload.sub]) picked = opts.usersById[payload.sub]!;
      } catch {
        /* ignore */
      }
    }
    const taskIdParam = /\/api\/tasks\/([^/]+)\/input/.exec(c.req.path)?.[1] ?? "";
    const perReqDb = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === users) {
              return { limit: async () => [picked] };
            }
            if (table === deviceTasks) {
              const row = opts.tasksById.get(taskIdParam);
              return { limit: async () => (row ? [row] : []) };
            }
            if (table === machines) {
              const rows = opts.machinesList;
              return Object.assign(Promise.resolve(rows), {
                limit: async (n: number) => rows.slice(0, n),
              });
            }
            return Object.assign(Promise.resolve([]), { limit: async () => [] });
          },
        }),
      }),
    };
    c.set("deps", { settings, db: perReqDb, redis: () => null } as unknown as Deps);
    await next();
  });
  app.route("/api/tasks", taskRoutes);
  app.onError((err, c) => errorResponse(c, err));
  return { app, settings };
}

describe("POST /api/tasks/:task_id/input media steer & wsManager transport", () => {
  const storageDir = mkdtempSync(join(tmpdir(), "memento-media-steer-srv-"));
  const u1 = {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alice@example.com",
    role: "member",
    status: "active",
    isActive: true,
  } as unknown as UserRow;
  const u2 = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "bob@example.com",
    role: "member",
    status: "active",
    isActive: true,
  } as unknown as UserRow;

  const tasksById = new Map<string, FakeTaskRow>();
  const machinesList: FakeMachineRow[] = [];
  const { app, settings } = makeTaskTestApp({
    storageDir,
    usersById: { [u1.id]: u1, [u2.id]: u2 },
    tasksById,
    machinesList,
  });

  afterEach(async () => {
    clearDeviceReportsForTests();
    tasksById.clear();
    machinesList.length = 0;
    for (const dev of wsManager.connectedIds()) {
      await wsManager.unregister(dev);
    }
  });

  afterAll(() => {
    clearDeviceReportsForTests();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it("prepares images and attachments and forwards full media steer payload over WS when device supports media_steer", async () => {
    const token = await createAccessToken(u1.id, "member", SECRET, 60);
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const convId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const deviceHash = "hash-mac-new";

    machinesList.push({
      id: "m-1",
      name: "MacBook Pro",
      collectorTokenHash: deviceHash,
      collectorVersion: "1.0.242",
    });
    tasksById.set(taskId, {
      id: taskId,
      deviceId: deviceHash,
      machineId: "m-1",
      userId: u1.id,
      action: "agent",
      status: "running",
      payload: { conversation_id: convId, device_name: "MacBook Pro", prompt: "init" },
    });

    recordOwner([deviceHash, "MacBook Pro"], u1.id);
    setDeviceCapabilities([deviceHash, "MacBook Pro"], {
      environment: { features: ["chat_attachments", "media_steer"] },
    });

    const { ws, sent } = makeFakeWs();
    await wsManager.register(deviceHash, ws, "MacBook Pro");

    const storedAtt = await storeUploadedAttachment(settings, u1.id, {
      name: "错误日志.txt",
      mime: "text/plain",
      data: Buffer.from("TypeError: boom\n"),
    });

    const res = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        input: "帮我看下截图和日志",
        images: [PNG_1X1_DATA_URL],
        attachments: [storedAtt],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(sent).toHaveLength(1);

    const frame = sent[0]!;
    expect(frame.type).toBe("task_input");
    expect(frame.task_id).toBe(taskId);
    expect(frame.display_text).toBe("帮我看下截图和日志");
    expect(frame.conversation_id).toBe(convId);
    expect(Array.isArray(frame.images)).toBe(true);
    expect((frame.images as string[])[0]).toBe(PNG_1X1_DATA_URL);
    expect(Array.isArray(frame.image_names)).toBe(true);
    const imgName = (frame.image_names as string[])[0]!;
    expect(imgName).toMatch(/^image_[a-f0-9]+_1\.png$/);

    const atts = frame.attachments as Array<Record<string, unknown>>;
    expect(atts).toHaveLength(1);
    expect(atts[0]!.name).toBe("错误日志.txt");
    expect(String(atts[0]!.disk_name)).toMatch(/^att_[a-f0-9]+_1\.txt$/);
    expect(String(atts[0]!.url)).toContain("?exp=");

    const agentPrompt = String(frame.input);
    expect(agentPrompt).toContain(`本地文件路径: /tmp/memento_images/${convId}/${imgName}`);
    expect(agentPrompt).toContain(`本地文件路径: /tmp/memento_attachments/${convId}/${String(atts[0]!.disk_name)}`);
    expect(agentPrompt).toContain("帮我看下截图和日志");

    // Both workbench storage copies (.png & .ref) were persisted
    const persistedImg = await loadChatImage(settings, u1.id, `/tmp/memento_images/${convId}/${imgName}`);
    expect(persistedImg).not.toBeNull();
    const persistedAtt = await loadChatAttachment(
      settings,
      u1.id,
      `/tmp/memento_attachments/${convId}/${String(atts[0]!.disk_name)}`,
    );
    expect(persistedAtt?.data.toString("utf8")).toBe("TypeError: boom\n");
  });

  it("matches media_steer via machine name alias and builds clean placeholder display_text when text is empty", async () => {
    const token = await createAccessToken(u1.id, "member", SECRET, 60);
    const taskId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const deviceHash = "hash-mac-alias";

    machinesList.push({
      id: "m-alias",
      name: "Work Mac (macOS)",
      collectorTokenHash: deviceHash,
      collectorVersion: "1.0.242",
    });
    tasksById.set(taskId, {
      id: taskId,
      deviceId: deviceHash,
      machineId: "m-alias",
      userId: u1.id,
      action: "agent",
      status: "running",
      payload: { prompt: "init" },
    });

    // Capabilities registered only under machine name, not collectorTokenHash
    recordOwner(["Work Mac (macOS)"], u1.id);
    setDeviceCapabilities(["Work Mac (macOS)"], {
      environment: { features: ["chat_attachments", "media_steer"] },
    });

    const { ws, sent } = makeFakeWs();
    await wsManager.register(deviceHash, ws);

    const storedAtt = await storeUploadedAttachment(settings, u1.id, {
      name: "report.pdf",
      mime: "application/pdf",
      data: Buffer.from("%PDF-1.7\n"),
    });

    const res = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        input: "   ",
        images: [PNG_1X1_DATA_URL, PNG_1X1_DATA_URL],
        attachments: [storedAtt],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.display_text).toBe("[图片 ×2] [附件: report.pdf]");
    // Falls back to taskId when conversation_id is absent
    expect(sent[0]!.conversation_id).toBe(taskId);
  });

  it("returns ok:false queued:false without dropping media when target daemon lacks media_steer", async () => {
    const token = await createAccessToken(u1.id, "member", SECRET, 60);
    const taskId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const convId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const deviceHash = "hash-legacy-daemon";

    tasksById.set(taskId, {
      id: taskId,
      deviceId: deviceHash,
      machineId: null,
      userId: u1.id,
      action: "agent",
      status: "running",
      payload: { conversation_id: convId, prompt: "init" },
    });

    recordOwner([deviceHash], u1.id);
    setDeviceCapabilities([deviceHash], {
      environment: { features: ["chat_attachments"] },
    });

    const { ws, sent } = makeFakeWs();
    await wsManager.register(deviceHash, ws);

    const res = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        input: "看看这张图",
        images: [PNG_1X1_DATA_URL],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: false,
      queued: false,
      reason: "device does not support mid-run media steer",
    });
    expect(sent).toHaveLength(0);
    // Must not queue into text-only server followups so the client keeps full media locally
    expect(await popFollowups(u1.id, convId)).toEqual([]);
  });

  it("returns ok:false queued:false when task is not running or device is offline with media", async () => {
    const token = await createAccessToken(u1.id, "member", SECRET, 60);
    const finishedId = "12121212-1212-4121-8121-121212121212";
    const offlineId = "34343434-3434-4343-8343-343434343434";
    const convId = "56565656-5656-4565-8565-565656565656";

    tasksById.set(finishedId, {
      id: finishedId,
      deviceId: "dev-fin",
      machineId: null,
      userId: u1.id,
      action: "agent",
      status: "succeeded",
      payload: { conversation_id: convId },
    });
    const finRes = await app.request(`/api/tasks/${finishedId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "补充", images: [PNG_1X1_DATA_URL] }),
    });
    expect(await finRes.json()).toEqual({
      ok: false,
      queued: false,
      reason: "task status is succeeded, not running",
    });
    expect(await popFollowups(u1.id, convId)).toEqual([]);

    tasksById.set(offlineId, {
      id: offlineId,
      deviceId: "dev-off",
      machineId: null,
      userId: u1.id,
      action: "agent",
      status: "running",
      payload: { conversation_id: convId },
    });
    recordOwner(["dev-off"], u1.id);
    setDeviceCapabilities(["dev-off"], { environment: { features: ["media_steer"] } });

    const offRes = await app.request(`/api/tasks/${offlineId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "离线带图", images: [PNG_1X1_DATA_URL] }),
    });
    expect(await offRes.json()).toEqual({ ok: false, queued: false });
    expect(await popFollowups(u1.id, convId)).toEqual([]);
  });

  it("keeps pure-text input 100% wire-compatible and rejects unauthorized attachments or >10 images", async () => {
    const token = await createAccessToken(u1.id, "member", SECRET, 60);
    const taskId = "78787878-7878-4787-8787-787878787878";
    const deviceHash = "hash-plain";

    tasksById.set(taskId, {
      id: taskId,
      deviceId: deviceHash,
      machineId: null,
      userId: u1.id,
      action: "agent",
      status: "running",
      payload: { conversation_id: "conv-plain" },
    });

    recordOwner([deviceHash], u1.id);
    setDeviceCapabilities([deviceHash], { environment: { features: ["chat_attachments", "media_steer"] } });
    const { ws, sent } = makeFakeWs();
    await wsManager.register(deviceHash, ws);

    // Pure text omits all optional media keys
    const plainRes = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "继续排查" }),
    });
    expect(plainRes.status).toBe(200);
    expect(await plainRes.json()).toEqual({ ok: true });
    expect(sent).toEqual([{ type: "task_input", task_id: taskId, input: "继续排查" }]);

    // Rejects >10 images with 422
    const tooManyRes = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "too many", images: Array(11).fill(PNG_1X1_DATA_URL) }),
    });
    expect(tooManyRes.status).toBe(422);

    // Rejects another user's attachment URL
    const otherAtt = await storeUploadedAttachment(settings, u2.id, {
      name: "secret.txt",
      mime: "text/plain",
      data: Buffer.from("bob-secret"),
    });
    const crossRes = await app.request(`/api/tasks/${taskId}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "偷看附件", attachments: [otherAtt] }),
    });
    expect(crossRes.status).toBe(200);
    expect(await crossRes.json()).toEqual({
      ok: false,
      queued: false,
      reason: "failed to prepare media",
    });
    expect(sent).toHaveLength(1);
  });

  it("forwards media steer fields across replicas via ws.send_input cluster RPC", async () => {
    const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
    const makeFakeCluster = (podId: string, remoteOwner: string | null) =>
      ({
        podId,
        redis: null,
        on: () => {},
        onPattern: () => {},
        onStart: () => {},
        onStop: () => {},
        own: async () => {},
        disown: async () => {},
        forget: () => {},
        publish: () => {},
        alive: async () => true,
        owners: async () => ({}),
        owner: async () => remoteOwner,
        op: (name: string, fn: (p: Record<string, unknown>) => Promise<unknown>) => {
          handlers.set(`${podId}:${name}`, fn);
        },
        call: async (pod: string, op: string, payload: Record<string, unknown>) => {
          const fn = handlers.get(`${pod}:${op}`);
          if (!fn) throw new Error(`missing op ${pod}:${op}`);
          return fn(payload);
        },
      }) as unknown as Cluster;

    const podA = new DeviceConnectionManager(makeFakeCluster("pod-a", "pod-b"));
    const podB = new DeviceConnectionManager(makeFakeCluster("pod-b", null));

    const { ws, sent } = makeFakeWs();
    await podB.register("dev-remote", ws);

    const okMedia = await podA.sendInput("dev-remote", "task-rpc-1", "【用户上传了图片 #1】\n\n看看", null, {
      displayText: "看看",
      conversationId: "conv-rpc-1",
      images: [PNG_1X1_DATA_URL],
      imageNames: ["image_abc_1.png"],
      attachments: [{ id: "a1", name: "a.txt", disk_name: "att_1.txt", url: "/api/media/file/x" }],
    });
    expect(okMedia).toBe(true);
    expect(sent[0]).toEqual({
      type: "task_input",
      task_id: "task-rpc-1",
      input: "【用户上传了图片 #1】\n\n看看",
      display_text: "看看",
      conversation_id: "conv-rpc-1",
      images: [PNG_1X1_DATA_URL],
      image_names: ["image_abc_1.png"],
      attachments: [{ id: "a1", name: "a.txt", disk_name: "att_1.txt", url: "/api/media/file/x" }],
    });

    // Plain-text RPC omits all media keys
    const okPlain = await podA.sendInput("dev-remote", "task-rpc-2", "纯文本追问");
    expect(okPlain).toBe(true);
    expect(sent[1]).toEqual({
      type: "task_input",
      task_id: "task-rpc-2",
      input: "纯文本追问",
    });
  });
});
