import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations } from "../src/db/pulled/schema";
import { attachDeviceWebSocket } from "../src/routes/tasks";
import { addUser, setupApp, TEST_DB } from "./helpers";

// The path a 单机模式 server takes end to end, as the user hit it on 2026-12-03: a device signs in (heartbeat →
// this server's exec key), its task socket is refused with another server's key and accepted with this one's,
// and a conversation sent with the page's default device ("自动") runs on it and keeps the reply. Each step of
// this failed once that day ("agent 没有响应", "显示设备离线").
describe.skipIf(!TEST_DB)("device sign-in → task socket → auto device → reply (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let server: HttpServer;
  let base: string;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    server = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 }) as HttpServer;
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    attachDeviceWebSocket(server, { settings: ctx.settings, db: ctx.db, redis: () => null } as never);
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    for (const s of sockets) s.terminate();
    await new Promise<void>((r) => server?.close(() => r()));
    await ctx?.sql.end();
  });

  const connect = (deviceId: string, token: string, key: string) =>
    new Promise<{ ws: WebSocket; first: Record<string, unknown> | null; closed: number | null }>((resolve) => {
      const ws = new WebSocket(`ws://${base}/api/tasks/ws/${deviceId}`, { headers: { "x-collector-token": token, "x-remote-exec-key": key } });
      sockets.push(ws);
      ws.once("message", (raw) => resolve({ ws, first: JSON.parse(raw.toString()) as Record<string, unknown>, closed: null }));
      ws.once("close", (code) => resolve({ ws, first: null, closed: code }));
    });

  it("runs an auto-device conversation on the signed-in device and keeps its reply", async () => {
    const owner = await addUser(ctx.db, { role: "owner" });
    const deviceHeaders = { "x-collector-token": owner.collectorToken!, "x-device-id": "e2e-dev", "x-device-name": "E2E (Linux)", "x-device-platform": "Linux", "content-type": "application/json" };

    // 1) Heartbeat: the device is known, and gets this server's exec key
    const hb = (await (await fetch(`http://${base}/api/ingest/heartbeat`, { method: "POST", headers: deviceHeaders, body: "{}" })).json()) as { remote_exec_key?: string };
    expect(hb.remote_exec_key).toBeTruthy();

    // 2) Another server's key is refused (4003); this server's is let in
    const refused = await connect("e2e-dev", owner.collectorToken!, "key-from-the-other-server");
    expect(refused.closed).toBe(4003);
    const device = await connect("e2e-dev", owner.collectorToken!, hb.remote_exec_key!);
    expect(device.first).toMatchObject({ type: "connected" });

    // The device answers what it is given
    device.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; task?: { id: string; payload: { command?: string } } };
      if (msg.type !== "task_dispatch" || !msg.task) return;
      device.ws.send(JSON.stringify({ type: "task_finished", task_id: msg.task.id, status: "succeeded", exit_code: 0, stdout: `ran: ${msg.task.payload.command}` }));
    });

    // 3) The page sends with its default device, "auto"
    const jwt = await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60);
    const res = await fetch(`http://${base}/api/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "echo 单机", execution_mode: "shell", device_id: "auto" }),
    });
    expect(res.status).toBe(200);
    const stream = await res.text();
    expect(stream).toContain("ran: echo 单机");
    expect(stream).not.toMatch(/设备离线|device_offline|未找到设备/);

    // 4) The reply is in the conversation
    const convId = /"type":"conversation_id","id":"([0-9a-f-]+)"/.exec(stream)?.[1];
    expect(convId).toBeTruthy();
    const [conv] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId!));
    const turns = conv!.turns as { role: string; content: string }[];
    expect(turns.at(-1)!.role).toBe("assistant");
    expect(JSON.stringify(turns.at(-1))).toContain("ran: echo 单机");
  }, 30_000);
});
